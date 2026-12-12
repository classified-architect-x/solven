import { formatMoney, money, type Permission, type TransactionState } from '@solven/core';
import { audit, type RequestMeta } from './audit.js';
import type { Session } from './auth/service.js';
import type { Database, Tx } from './db.js';
import { AppError, notFound } from './errors.js';
import { type AccessDeps, inOrganisation } from './organisations/access.js';

export type AlertKind =
  | 'payment_confirmed'
  | 'payment_failed'
  | 'payment_outcome_unknown'
  | 'payment_not_recorded'
  | 'payment_slow'
  | 'payment_unreachable'
  | 'payment_waiting'
  | 'wallet_differs'
  | 'statement_gap'
  | 'entry_not_on_statement'
  | 'statement_unexplained'
  | 'bank_feed_stopped'
  | 'bank_feed_failing'
  | 'security_event';

export type TrackingState = 'on' | 'late' | 'paused' | 'off';
const LATE_AFTER_MS = 10 * 60_000;

/** Open an alert, unless the same one is already open. How serious it is and who may see it depend only on its kind. */
export async function raiseAlert(tx: Tx, orgId: string, kind: AlertKind, subjectId: string, detail: Record<string, unknown> = {}): Promise<void> {
  await tx.query('insert into alerts (org_id, kind, subject_id, detail) values ($1, $2, $3, $4) on conflict (org_id, kind, subject_id) where closed_at is null do nothing', [
    orgId,
    kind,
    subjectId,
    JSON.stringify(detail),
  ]);
}

/** Whether automatic tracking is really running, judged by when it last finished and not by the setting alone. */
export async function trackingState(db: Database, enabled: boolean): Promise<{ state: TrackingState; lastRunAt: Date | null; sendingFailedSince: Date | null }> {
  return db.transaction({}, async (tx) => {
    const { rows } = await tx.query<{ last_run_at: Date | null; sending_failed_since: Date | null; read_only: boolean; now: Date }>(
      'select s.last_run_at, s.sending_failed_since, c.read_only, now() from tracker_status s, platform_controls c',
    );
    const r = rows[0];
    const lastRunAt = r?.last_run_at ?? null;
    const recent = r && lastRunAt && r.now.getTime() - lastRunAt.getTime() < LATE_AFTER_MS;
    const state = !enabled ? 'off' : r?.read_only ? 'paused' : recent ? 'on' : 'late';
    return { state, lastRunAt, sendingFailedSince: r?.sending_failed_since ?? null };
  });
}

interface AlertRow {
  id: string;
  kind: AlertKind;
  severity: 'info' | 'warning' | 'critical';
  audience: Permission;
  stays: boolean;
  subject_id: string;
  detail: { type?: string; reason?: string };
  opened_at: Date;
  who: string | null;
  reference: string | null;
  amount: string | null;
  currency: string | null;
  state: TransactionState | null;
  provider: string | null;
  outcome_note: string | null;
  recipient: string | null;
  wallet: string | null;
  difference: string | null;
  wallet_currency: string | null;
  account: string | null;
  account_currency: string | null;
  gap: string | null;
  open_lines: number | null;
  overdue: number | null;
  feed_account: string | null;
  feed_account_id: string | null;
  feed_note: string | null;
}

export class AlertService {
  readonly #deps: AccessDeps;
  readonly #tracking: boolean;

  constructor(deps: AccessDeps, tracking: boolean) {
    this.#deps = deps;
    this.#tracking = tracking;
  }

  async list(session: Session, orgId: string) {
    const alerts = await inOrganisation(this.#deps, session, orgId, 'org:read', async (tx, member) => {
      const { rows } = await tx.query<AlertRow>(
        `select a.id, a.kind, k.severity, k.audience, k.stays, a.subject_id, a.detail, a.opened_at, u.display_name as who,
                t.reference, t.amount::text, t.currency, t.state, t.provider, t.outcome_note, b.name as recipient,
                w.name as wallet, (w.confirmed + w.pending - account_balance(w.ledger_account_id))::text as difference, w.currency as wallet_currency,
                f.ledger_account_id as feed_account_id, f.note as feed_note, fa.name as feed_account,
                s.name as account, s.currency as account_currency,
                case a.kind when 'statement_gap' then statement_gap(s.id)::text end as gap,
                case a.kind when 'entry_not_on_statement' then (select count(*)::int from entries_not_on_statement(s.id)) end as overdue,
                case a.kind when 'statement_unexplained' then (select count(*)::int from statement_lines l where l.ledger_account_id = s.id and l.match_id is null) end as open_lines
         from alerts a join alert_kinds k on k.kind = a.kind
         left join transactions t on a.kind like 'payment\\_%' and t.id::text = a.subject_id
         left join beneficiaries b on b.id = t.beneficiary_id
         left join bitcoin_wallets w on a.kind = 'wallet_differs' and w.id::text = a.subject_id
         left join ledger_accounts s on a.kind in ('statement_gap', 'entry_not_on_statement', 'statement_unexplained') and s.id::text = a.subject_id
         left join bank_feeds f on a.kind like 'bank\\_feed\\_%' and f.id::text = a.subject_id
         left join ledger_accounts fa on fa.id = f.ledger_account_id
         left join users u on a.kind = 'security_event' and u.id::text = a.detail ->> 'userId'
         where a.org_id = $1 and a.closed_at is null and k.audience = any($2)
         order by array_position(array['critical', 'warning', 'info'], k.severity), a.opened_at desc limit 200`,
        [orgId, [...member.permissions]],
      );
      return rows.map((r) => ({
        id: r.id,
        kind: r.kind,
        severity: r.severity,
        message: describe(r),
        link: linkOf(r),
        openedAt: r.opened_at.toISOString(),
        canDismiss: !r.stays && member.permissions.has('alerts:manage'),
      }));
    });
    const t = await trackingState(this.#deps.db, this.#tracking);
    return { alerts, tracking: { state: t.state, lastRunAt: t.lastRunAt?.toISOString() ?? null, sendingFailedSince: t.sendingFailedSince?.toISOString() ?? null } };
  }

  /** For everyone in the organisation, so it is on record who did it. */
  async dismiss(session: Session, orgId: string, id: string, meta: RequestMeta): Promise<void> {
    await inOrganisation(this.#deps, session, orgId, 'alerts:manage', async (tx, member) => {
      const { rows } = await tx.query<{ kind: AlertKind; subject_id: string; severity: string; audience: Permission; stays: boolean }>(
        `select a.kind, a.subject_id, k.severity, k.audience, k.stays from alerts a join alert_kinds k on k.kind = a.kind where a.org_id = $1 and a.id = $2 and a.closed_at is null for update of a`,
        [orgId, id],
      );
      const alert = rows[0];
      if (!alert || !member.permissions.has(alert.audience)) throw notFound('Alert');
      if (alert.stays) throw new AppError(409, 'ALERT_STILL_TRUE', 'This alert goes away by itself once its cause is solved.');
      // Someone using a stolen session should not be able to hide what they did.
      if (alert.severity === 'critical') this.#deps.auth.requireRecentMfa(session);
      await tx.query('update alerts set closed_at = now(), closed_by = $2 where id = $1', [id, session.userId]);
      await audit(tx, meta, {
        orgId,
        userId: session.userId,
        action: 'alert.dismissed',
        targetType: 'alert',
        targetId: id,
        detail: { kind: alert.kind, subject: alert.subject_id },
      });
    });
  }
}

const SECURITY: Readonly<Record<string, (who: string) => string>> = {
  'auth.account_paused': (who) =>
    `Too many wrong passwords or codes were tried on the account of ${who}, so it was paused for a while. If that was not them, someone may be guessing.`,
  'auth.mfa_disabled': (who) => `${who} turned off two-step verification.`,
  'access.role_escalation_refused': (who) => `${who} tried to give or change a role that they are not allowed to. It was refused.`,
  'bitcoin.private_key_refused': (who) => `${who} pasted a private key or backup words. SOLVEN did not keep it, but that wallet should be treated as exposed.`,
  'bitcoin.source_wrong': () => 'A Bitcoin data source gave false information about a coin, so a payment was not prepared. Replace that source.',
  'payments.live_refused': (who) => `${who} tried to pay through a real-money connection, which is switched off. It was refused.`,
};

const WAITING: Partial<Record<TransactionState, string>> = {
  HELD: 'is on hold because information is missing',
  UNDER_REVIEW: 'has been waiting more than a day for a review',
  AWAITING_APPROVAL: 'has been waiting more than a day for approval',
  APPROVED: 'was approved more than a day ago but not sent',
  EXECUTING: 'has been waiting more than a day for a signature in your wallet',
};

function linkOf(r: AlertRow): string {
  if (r.kind === 'wallet_differs') return 'bitcoin';
  if (r.kind === 'security_event') return 'security';
  if (r.feed_account_id) return `statements/${r.feed_account_id}`;
  return `${r.account ? 'statements' : 'transactions'}/${r.subject_id}`;
}

function describe(r: AlertRow): string {
  if (r.kind === 'security_event') {
    const type = r.detail.type ?? '';
    return (SECURITY[type] ?? (() => `A critical security event was recorded: ${type}.`))(r.who ?? 'Someone');
  }
  if (r.kind === 'wallet_differs') {
    const difference = BigInt(r.difference ?? '0');
    const size = formatMoney(money(difference < 0n ? -difference : difference, r.wallet_currency ?? 'BTC'));
    return `${r.wallet} holds ${size} ${r.wallet_currency} ${difference < 0n ? 'less' : 'more'} than the ledger says. Post an entry that explains it.`;
  }
  if (r.kind === 'bank_feed_stopped') return `${r.feed_account} is no longer read from the bank, because something needs you. ${r.feed_note ?? ''}`.trim();
  if (r.kind === 'bank_feed_failing') return `${r.feed_account} could not be read from the bank for more than six hours. ${r.feed_note ?? ''} SOLVEN keeps trying.`;
  const count = (n: number | null, one: string, many: string) => `${n ?? 0} ${n === 1 ? one : many}`;
  if (r.kind === 'statement_gap')
    return `The statements imported for ${r.account} do not add up: ${formatMoney(money(BigInt(r.gap ?? '0'), r.account_currency ?? 'USD')).replace('-', '')} ${r.account_currency} is missing or counted twice. A statement in between may not have been imported.`;
  if (r.kind === 'entry_not_on_statement')
    return `${count(r.overdue, 'ledger entry', 'ledger entries')} for ${r.account} should be on the bank statement by now, but ${r.overdue === 1 ? 'is' : 'are'} not. Check whether the money really moved.`;
  if (r.kind === 'statement_unexplained')
    return `${count(r.open_lines, 'line', 'lines')} on the bank statement of ${r.account} ${r.open_lines === 1 ? 'is' : 'are'} not in the ledger.`;
  const what = `${r.reference ?? 'A payment'}: ${r.amount && r.currency ? `${formatMoney(money(BigInt(r.amount), r.currency))} ${r.currency}` : 'a payment'}${r.recipient ? ` to ${r.recipient}` : ''}`;
  switch (r.kind) {
    case 'payment_confirmed':
      return `${what} is confirmed and in the ledger.`;
    case 'payment_failed':
      return `${what} failed. ${r.outcome_note ?? ''}`.trim();
    case 'payment_outcome_unknown':
      return `${what} may or may not have been paid. Do not pay it again. SOLVEN keeps asking.`;
    case 'payment_not_recorded':
      return `${what} went through, but the ledger would not record it: ${r.detail.reason ?? 'the reason is unknown.'} SOLVEN tries again every hour.`;
    case 'payment_slow':
      return r.provider?.startsWith('bitcoin-')
        ? `${what} was sent more than six hours ago and is still not final. If it is stuck, raise its fee in your wallet.`
        : `${what} was sent more than a day ago and the provider has not finished it.`;
    case 'payment_unreachable':
      return `${what} cannot be checked, because the provider or network has not answered for more than half an hour. Do not pay it again.`;
    case 'payment_waiting':
      return `${what} ${(r.state && WAITING[r.state]) ?? 'is waiting for someone'}.`;
  }
}
