import { randomUUID } from 'node:crypto';
import { type AlertSender, alertText } from './alert-sender.js';
import type { BankService } from './banks/service.js';
import type { BitcoinService } from './bitcoin/service.js';
import { platformControls } from './controls.js';
import type { Database } from './db.js';
import { loggableError } from './errors.js';
import type { PaymentService } from './payments/service.js';

interface Log {
  error(obj: object, msg: string): void;
  info(obj: object, msg: string): void;
}
export interface TrackerDeps {
  readonly db: Database;
  readonly payments: PaymentService;
  readonly bitcoin: BitcoinService;
  readonly banks: BankService;
  /** Absent when alerts are shown only inside SOLVEN. */
  readonly sender?: AlertSender | undefined;
  readonly log: Log;
}

const PAYMENTS_AT_ONCE = 4;
const ROUNDS = 25;
const FIRST_ROUND_MS = 1_000;

/**
 * Follows open payments, keeps wallets and connected bank accounts up to date and
 * raises alerts, without anyone asking. It only reads from banks and networks. Recording a confirmed
 * outcome is the one thing it may change, and the database refuses it any other
 * step. Several copies can run at once: each piece of work is claimed first.
 */
export class Tracker {
  readonly #deps: TrackerDeps;
  #timer: NodeJS.Timeout | undefined;
  #running: Promise<void> | undefined;
  #stopped = false;

  constructor(deps: TrackerDeps) {
    this.#deps = deps;
  }

  start(everyMs: number): void {
    const next = (inMs: number) => {
      if (this.#stopped) return;
      this.#timer = setTimeout(() => {
        void this.runOnce().finally(() => next(everyMs));
      }, inMs);
    };
    this.#deps.log.info({ everyMs, sendsAlerts: this.#deps.sender !== undefined }, 'automatic tracking is on');
    // Almost at once, to catch up on whatever happened while SOLVEN was not running.
    next(FIRST_ROUND_MS);
  }

  /** Waits for work in progress. Anything cut short is picked up again when its claim runs out. */
  async stop(): Promise<void> {
    this.#stopped = true;
    clearTimeout(this.#timer);
    await this.#running;
  }

  /** One complete round. Calls that overlap share the round in progress. */
  runOnce(): Promise<void> {
    this.#running ??= this.#round().finally(() => {
      this.#running = undefined;
    });
    return this.#running;
  }

  async #round(): Promise<void> {
    const { db, bitcoin, banks } = this.#deps;
    // One failing part must not keep the others from running.
    const part = async (name: string, work: () => Promise<unknown>): Promise<boolean> => {
      try {
        await work();
        return true;
      } catch (err) {
        this.#deps.log.error({ part: name, error: loggableError(err) }, 'automatic tracking had a problem');
        return false;
      }
    };
    let readOnly = true;
    await part('controls', async () => {
      readOnly = (await platformControls(db)).readOnly;
    });
    // In read-only emergency mode nothing may change, and that includes this.
    if (readOnly) return;

    const followed = await part('payments', () => this.#payments());
    await part('wallets', async () => {
      const { rows } = await db.transaction({}, (tx) =>
        tx.query<{ org_id: string; wallet_id: string }>('select org_id, wallet_id from tracking_claim_wallets($1, $2)', [10, bitcoin.connectedNetworks()]),
      );
      for (const w of rows) if (!this.#stopped) await part('wallet', () => bitcoin.readWallet(w.org_id, w.wallet_id));
    });
    await part('banks', async () => {
      const { rows } = await db.transaction({}, (tx) => tx.query<{ org_id: string; feed_id: string }>('select org_id, feed_id from bank_feeds_claim($1)', [10]));
      for (const f of rows) if (!this.#stopped) await part('bank account', () => banks.readDue(f.org_id, f.feed_id, { requestId: `tracking-${randomUUID()}` }));
    });
    const swept = await part('alerts', () => db.transaction({}, (tx) => tx.query('select alerts_sweep()')));
    const sent = await part('sending', () => this.#send());
    // A source that does not answer is normal. Not getting through a round is not, and people can see it.
    await part('status', () =>
      db.transaction({}, (tx) =>
        tx.query(
          `update tracker_status set last_run_at = case when $1 then now() else last_run_at end,
             sending_failed_since = case when $2 then null else coalesce(sending_failed_since, now()) end`,
          [followed && swept, sent],
        ),
      ),
    );
  }

  async #payments(): Promise<void> {
    const { db, payments } = this.#deps;
    for (let round = 0; round < ROUNDS && !this.#stopped; round++) {
      const { rows } = await db.transaction({}, (tx) =>
        tx.query<{ org_id: string; transaction_id: string }>('select org_id, transaction_id from tracking_claim_payments($1)', [PAYMENTS_AT_ONCE]),
      );
      if (!rows.length) return;
      const results = await Promise.allSettled(rows.map((p) => payments.follow(p.org_id, p.transaction_id, { requestId: `tracking-${randomUUID()}` })));
      for (const [i, r] of results.entries()) {
        if (r.status === 'rejected') this.#deps.log.error({ transactionId: rows[i]?.transaction_id, error: loggableError(r.reason) }, 'a payment could not be followed up');
      }
    }
  }

  /** Says only how many things need attention and how serious they are. Marked as sent only after it arrived. */
  async #send(): Promise<void> {
    const { db, sender } = this.#deps;
    if (!sender) return;
    const { rows } = await db.transaction({}, (tx) => tx.query<{ id: string; severity: string }>('select id, severity from alerts_claim_unsent()'));
    if (!rows.length) return;
    const critical = rows.filter((r) => r.severity === 'critical').length;
    await sender.send(alertText(rows.length, critical), critical > 0);
    await db.transaction({}, (tx) => tx.query('select alerts_mark_sent($1)', [rows.map((r) => r.id)]));
  }
}
