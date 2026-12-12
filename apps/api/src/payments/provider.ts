import type { Money } from '@solven/core';
import type { Database } from '../db.js';
import { AppError } from '../errors.js';

/**
 * internal    inside SOLVEN's own ledger; no provider involved
 * simulated   nothing leaves SOLVEN
 * sandbox     a provider's test system; no real money
 * live        real money
 */
export type ProviderMode = 'simulated' | 'sandbox' | 'live';

export interface PaymentInstruction {
  /** Sent to the provider so that repeating a request cannot pay twice. */
  readonly idempotencyKey: string;
  readonly orgId: string;
  readonly sourceAccountId: string;
  readonly amount: Money;
  /** The most that may be paid in network fees on top, in minor units of the same currency. */
  readonly feeLimit: bigint;
  readonly reference: string;
  readonly beneficiary: { readonly name: string; readonly country: string; readonly accountNumber: string };
}

export type SubmitResult =
  | { readonly status: 'settled'; readonly reference: string /** What was actually paid in network fees. */; readonly fee?: bigint }
  | {
      readonly status: 'accepted';
      readonly reference: string /** What it is waiting for, in plain words. */;
      readonly note?: string;
      /** False while the payment waits for a person and has not reached the provider. */
      readonly underWay?: boolean;
    }
  | { readonly status: 'failed'; readonly reason: string };

export type LookupResult = SubmitResult | { readonly status: 'not_found' };

/**
 * What every payment connection must implement. `submit` may return `failed`
 * only when the provider has confirmed that no money moved. Anything it throws,
 * including a timeout, is treated as an unknown outcome.
 */
export interface PaymentProvider {
  readonly id: string;
  readonly name: string;
  readonly mode: ProviderMode;
  /** How long after sending "we have no such payment" can be believed. */
  readonly absenceIsFinalAfterMs: number;
  /** How long this connection may take to answer. Defaults to 15 seconds. */
  readonly timeoutMs?: number;
  /**
   * Optional: gather everything needed and return the step that submits it. Runs
   * before the payment is committed to, so it must have no effect anywhere. If it
   * throws, nothing has happened and the payment simply stays approved.
   */
  prepare?(instruction: PaymentInstruction, signal: AbortSignal): Promise<(signal: AbortSignal) => Promise<SubmitResult>>;
  submit(instruction: PaymentInstruction, signal: AbortSignal): Promise<SubmitResult>;
  lookup(idempotencyKey: string, orgId: string, signal: AbortSignal): Promise<LookupResult>;
}

/**
 * Real money stays off until every item in PRODUCTION_READINESS.md is met for a
 * specific connection. There is deliberately no setting that bypasses this: it
 * takes a reviewed code change.
 */
export function assertMayExecute(provider: PaymentProvider): void {
  if (provider.mode === 'live') {
    throw new AppError(403, 'LIVE_PAYMENTS_DISABLED', 'Real-money payments are switched off in this version of SOLVEN.', { type: 'payments.live_refused', severity: 'critical' });
  }
}

/**
 * A stand-in for a bank. The last four digits of the recipient's account number
 * choose what happens, so every outcome can be rehearsed:
 *   0002  refused by the bank
 *   0003  paid, but the bank's answer is lost
 *   0004  never arrives, and the answer is lost
 *   0005  accepted, and paid by the second time we ask
 *   other paid at once
 */
export class SimulatedProvider implements PaymentProvider {
  readonly id = 'simulator';
  readonly name = 'Payment simulator (no real money)';
  readonly mode = 'simulated';
  readonly absenceIsFinalAfterMs = 0;
  readonly #db: Database;

  constructor(db: Database) {
    this.#db = db;
  }

  async submit(i: PaymentInstruction): Promise<SubmitResult> {
    const scenario = i.beneficiary.accountNumber.slice(-4);
    if (scenario === '0004') throw new Error('simulated: connection lost before the bank received the payment');
    const outcome = scenario === '0002' ? 'failed' : scenario === '0005' ? 'pending' : 'settled';
    await this.#db.transaction({ orgId: i.orgId }, (tx) =>
      tx.query('insert into simulated_payments (idempotency_key, org_id, outcome) values ($1, $2, $3) on conflict do nothing', [i.idempotencyKey, i.orgId, outcome]),
    );
    if (scenario === '0003') throw new Error('simulated: connection lost after the bank received the payment');
    return this.#answer(i.idempotencyKey, outcome);
  }

  async lookup(idempotencyKey: string, orgId: string): Promise<LookupResult> {
    const row = await this.#db.transaction({ orgId }, async (tx) => {
      const { rows } = await tx.query<{ outcome: 'settled' | 'failed' | 'pending' }>(
        `update simulated_payments set lookups = lookups + 1, outcome = case when outcome = 'pending' and lookups >= 1 then 'settled' else outcome end
         where idempotency_key = $1 returning outcome`,
        [idempotencyKey],
      );
      return rows[0];
    });
    return row ? this.#answer(idempotencyKey, row.outcome) : { status: 'not_found' };
  }

  #answer(key: string, outcome: 'settled' | 'failed' | 'pending'): SubmitResult {
    if (outcome === 'failed') return { status: 'failed', reason: 'Simulated refusal: the account cannot receive payments.' };
    return { status: outcome === 'pending' ? 'accepted' : 'settled', reference: `SIM-${key.slice(0, 8).toUpperCase()}` };
  }
}
