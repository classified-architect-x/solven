import {
  canTransition,
  evaluateApprovalAuthority,
  evaluateExecutionAuthority,
  externalPaymentLines,
  fingerprint,
  internalTransferLines,
  type Money,
  money,
  parseMoney,
  stateForDecision,
  type TransactionKind,
  type TransactionState,
  toDTO,
} from '@solven/core';
import { raiseAlert } from '../alerts.js';
import { audit, type ErrorLog, type RequestMeta } from '../audit.js';
import type { Session } from '../auth/service.js';
import { type Tx, violatedConstraint } from '../db.js';
import { AppError, notFound } from '../errors.js';
import { insertEntry, ledgerRefusal, lockAccounts } from '../ledger.js';
import { type AccessDeps, attributed, inOrganisation, type Member } from '../organisations/access.js';
import { type Keyring, open, secretContext } from '../security/envelope.js';
import type { PaymentConnections } from './connections.js';
import { evaluate, failedChecks, type TransactionRow } from './evaluation.js';
import { assertMayExecute, type LookupResult, type PaymentInstruction, type PaymentProvider, type SubmitResult } from './provider.js';
import { listTransactions, transactionDetail } from './views.js';

const PROVIDER_TIMEOUT_MS = 15_000;
/** Long enough that a request still in flight cannot be mistaken for a lost one. */
const STUCK_AFTER_MS = 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export interface Proposal {
  readonly kind: TransactionKind;
  readonly sourceAccountId: string;
  readonly destinationAccountId: string;
  readonly beneficiaryId?: string | undefined;
  readonly amount: string;
  readonly currency: string;
  readonly reference: string;
  /** The most that may be paid in network fees. Needed for Bitcoin, refused elsewhere. */
  readonly feeLimit?: string | undefined;
}

type Outcome = LookupResult | { readonly status: 'unknown'; readonly reason: string };
type Result = { state: TransactionState };
type Stamp = 'reviewed_at' | 'authorised_at' | 'executed_at' | 'finished_at';
type Extra = Partial<Record<'required_approvals' | 'reviewed_by' | 'provider_reference' | 'outcome_note' | 'fee_paid', string | number>> & { stamp?: Stamp };

const COLUMNS = `id, kind, source_account_id, destination_account_id, beneficiary_id, amount::text, currency, reference, provider, provider_mode, request_fingerprint,
  fee_limit::text, fee_account_id, beneficiary_version, accepted_at, initiated_by, state, required_approvals, reviewed_by, executed_at, provider_reference`;
const wrongState = (message: string) => new AppError(409, 'WRONG_STATE', message);
const actorOf = (m: Member) => ({ kind: 'user' as const, id: m.userId, permissions: m.permissions });

export class PaymentService {
  readonly #deps: AccessDeps;
  readonly #keyring: Keyring;
  readonly #connections: PaymentConnections;
  readonly #log: ErrorLog;

  constructor(deps: AccessDeps, keyring: Keyring, connections: PaymentConnections, log: ErrorLog) {
    this.#deps = deps;
    this.#keyring = keyring;
    this.#connections = connections;
    this.#log = log;
  }

  get connections() {
    return this.#connections.all().map(({ id, name, mode }) => ({ id, name, mode }));
  }

  /** Record what someone wants to happen and let the policy engine decide the next step. Moves nothing. */
  async propose(session: Session, orgId: string, p: Proposal, idempotencyKey: string, meta: RequestMeta): Promise<{ id: string; state: TransactionState; repeated: boolean }> {
    const amount = parseMoney(p.amount, p.currency);
    const reference = p.reference.trim();
    const { feeLimit: feeText, ...rest } = p;
    const feeLimit = feeText === undefined ? 0n : parseMoney(feeText, p.currency).amount;
    const print = fingerprint({ ...rest, amount: amount.amount, reference, beneficiaryId: p.beneficiaryId ?? null, ...(feeText === undefined ? {} : { feeLimit }) });
    const attempt = () =>
      inOrganisation(this.#deps, session, orgId, 'transactions:propose', async (tx) => {
        const before = await tx.query<TransactionRow>(`select ${COLUMNS} from transactions where org_id = $1 and idempotency_key = $2`, [orgId, idempotencyKey]);
        const same = before.rows[0];
        if (same) {
          if (same.request_fingerprint !== print) throw new AppError(409, 'IDEMPOTENCY_KEY_REUSED', 'This idempotency key was already used for a different request.');
          return { id: same.id, state: same.state, repeated: true };
        }
        const beneficiaryVersion = await this.#checkParties(tx, orgId, p, amount);
        const external = p.kind === 'external_payment';
        const route = external ? await this.#connections.route(tx, orgId, p.sourceAccountId, p.currency) : null;
        if (route) assertMayExecute(route.provider);
        if (feeLimit > 0n && !route?.feeAccountId) throw new AppError(422, 'UNEXPECTED_FEE_LIMIT', 'This kind of payment has no network fee.');
        if (feeLimit <= 0n && route?.feeAccountId) throw new AppError(422, 'FEE_LIMIT_NEEDED', 'Say how much may be paid in network fees, for example 0.00002.');
        const via = route ? [route.provider.id, route.provider.mode] : ['ledger', 'internal'];
        const { rows } = await tx.query<TransactionRow>(
          `insert into transactions (org_id, kind, source_account_id, destination_account_id, beneficiary_id, amount, currency, reference, provider, provider_mode, idempotency_key, request_fingerprint, initiated_by,
             fee_limit, fee_account_id, beneficiary_version)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16) returning ${COLUMNS}`,
          [
            orgId,
            p.kind,
            p.sourceAccountId,
            p.destinationAccountId,
            external ? p.beneficiaryId : null,
            amount.amount.toString(),
            amount.currency,
            reference,
            ...via,
            idempotencyKey,
            print,
            session.userId,
            feeLimit.toString(),
            route?.feeAccountId ?? null,
            beneficiaryVersion,
          ],
        );
        const t = rows[0] as TransactionRow;
        await this.#event(tx, orgId, t.id, 'PROPOSED', session.userId, 'Proposed');
        const state = await this.#decide(tx, orgId, t, session.userId);
        await audit(tx, meta, {
          orgId,
          userId: session.userId,
          action: 'transaction.proposed',
          targetType: 'transaction',
          targetId: t.id,
          detail: { kind: p.kind, amount: toDTO(amount), state },
        });
        return { id: t.id, state, repeated: false };
      });
    try {
      return await attempt();
    } catch (err) {
      // The same request arrived twice at once and the other one won: return its result.
      if (violatedConstraint(err) === 'transactions_org_id_idempotency_key_key') return attempt();
      throw err;
    }
  }

  async approve(session: Session, orgId: string, id: string, note: string | undefined, meta: RequestMeta): Promise<Result> {
    return inOrganisation(this.#deps, session, orgId, 'transactions:approve', async (tx, member) => {
      const t = await this.#lock(tx, orgId, id);
      const { rows } = await tx.query<{ user_id: string }>('select user_id from transaction_approvals where transaction_id = $1', [id]);
      const verdict = evaluateApprovalAuthority({
        approver: actorOf(member),
        initiator: { kind: 'user', id: t.initiated_by },
        state: t.state,
        existingApproverIds: rows.map((r) => r.user_id),
      });
      if (!verdict.allowed) throw new AppError(409, 'APPROVAL_REFUSED', verdict.reason);
      await this.#sameRecipientDetails(tx, t);
      await tx.query('insert into transaction_approvals (org_id, transaction_id, user_id, note) values ($1, $2, $3, $4)', [orgId, id, session.userId, note?.trim() || null]);
      const count = rows.length + 1;
      await audit(tx, meta, {
        orgId,
        userId: session.userId,
        action: 'transaction.approved',
        targetType: 'transaction',
        targetId: id,
        detail: { approval: count, required: t.required_approvals },
      });
      if (count < t.required_approvals) return { state: t.state };
      return this.#move(tx, orgId, id, 'APPROVED', session.userId, `Approved by ${count} of ${t.required_approvals} required`, { stamp: 'authorised_at' });
    });
  }

  reject(session: Session, orgId: string, id: string, reason: string, meta: RequestMeta): Promise<Result> {
    return inOrganisation(this.#deps, session, orgId, 'transactions:approve', async (tx) => {
      const t = await this.#lock(tx, orgId, id);
      if (t.state !== 'AWAITING_APPROVAL' && t.state !== 'UNDER_REVIEW') throw wrongState('This transaction is not waiting for a decision.');
      await audit(tx, meta, { orgId, userId: session.userId, action: 'transaction.rejected', targetType: 'transaction', targetId: id, detail: { reason } });
      return this.#move(tx, orgId, id, 'REJECTED', session.userId, reason, { stamp: 'finished_at' });
    });
  }

  /** A second person has examined a flagged transaction. It still needs its normal approvals. */
  clearReview(session: Session, orgId: string, id: string, reason: string, meta: RequestMeta): Promise<Result> {
    return inOrganisation(this.#deps, session, orgId, 'transactions:approve', async (tx) => {
      const t = await this.#lock(tx, orgId, id);
      if (t.state !== 'UNDER_REVIEW') throw wrongState('This transaction is not under review.');
      if (t.initiated_by === session.userId) throw new AppError(409, 'REVIEW_REFUSED', 'Someone other than the person who started it must review it.');
      const result = await evaluate(tx, orgId, { ...t, reviewed_by: session.userId }, 'review', 0);
      if (result.decision !== 'REQUIRES_HUMAN_APPROVAL') throw new AppError(409, 'POLICY_REFUSED', failedChecks(result));
      await audit(tx, meta, { orgId, userId: session.userId, action: 'transaction.review_cleared', targetType: 'transaction', targetId: id, detail: { reason } });
      const extra = { reviewed_by: session.userId, required_approvals: result.requiredApprovals, stamp: 'reviewed_at' as const };
      return this.#move(tx, orgId, id, 'AWAITING_APPROVAL', session.userId, `Review cleared: ${reason}`, extra);
    });
  }

  /** Try again once information that was missing has become available. */
  reevaluate(session: Session, orgId: string, id: string): Promise<Result> {
    return inOrganisation(this.#deps, session, orgId, 'transactions:propose', async (tx) => {
      const t = await this.#lock(tx, orgId, id);
      if (t.state !== 'HELD') throw wrongState('Only a transaction on hold can be checked again.');
      return { state: await this.#decide(tx, orgId, t, session.userId) };
    });
  }

  cancel(session: Session, orgId: string, id: string, reason: string, meta: RequestMeta): Promise<Result> {
    return inOrganisation(this.#deps, session, orgId, 'transactions:cancel', async (tx) => {
      const t = await this.#lock(tx, orgId, id);
      if (!canTransition(t.state, 'CANCELLED')) throw wrongState('This transaction can no longer be cancelled.');
      await audit(tx, meta, { orgId, userId: session.userId, action: 'transaction.cancelled', targetType: 'transaction', targetId: id, detail: { reason } });
      return this.#move(tx, orgId, id, 'CANCELLED', session.userId, reason, { stamp: 'finished_at' });
    });
  }

  /**
   * Carry out an approved transaction. Every rule is checked again first, because
   * balances, limits, freezes and people's roles may have changed since approval.
   */
  async execute(session: Session, orgId: string, id: string, meta: RequestMeta): Promise<Result> {
    const ready = await this.#prepare(session, orgId, id);
    const step = await this.#start(session, orgId, id, meta);
    // Returned rather than thrown, so that the refusing evaluation stays on record.
    if ('refused' in step) throw new AppError(409, 'POLICY_REFUSED', step.refused);
    if ('done' in step) return step.done;

    // "Executing" is already committed. If SOLVEN stops here, the payment is found
    // again as unfinished and looked up with the provider. It is never sent again.
    const { provider, send } = step;
    let outcome: Outcome;
    try {
      outcome = await withTimeout((signal) => (ready ? ready(signal) : provider.submit(send, signal)), provider.timeoutMs);
    } catch (err) {
      this.#log.error({ transactionId: id, provider: provider.id, reason: (err as Error).message }, 'payment outcome is unknown');
      outcome = { status: 'unknown', reason: 'The provider did not give a clear answer.' };
    }
    return { state: await this.#record(session.userId, orgId, id, outcome, meta) };
  }

  /** Ask the provider what really happened. Never sends anything. */
  async reconcile(session: Session, orgId: string, id: string, meta: RequestMeta): Promise<Result & { answer: string }> {
    const t = await inOrganisation(this.#deps, session, orgId, 'transactions:reconcile', async (tx) => {
      const row = await this.#lock(tx, orgId, id);
      if (row.kind !== 'external_payment' || (row.state !== 'OUTCOME_UNKNOWN' && row.state !== 'EXECUTING'))
        throw wrongState('Only a payment that was sent and has no final outcome can be reconciled.');
      return row;
    });
    const provider = this.#connections.find(t.provider);
    if (!provider) throw new AppError(409, 'PROVIDER_CHANGED', 'The connection that sent this payment is no longer configured.');
    let answer: LookupResult;
    try {
      answer = await withTimeout((signal) => provider.lookup(t.id, orgId, signal), provider.timeoutMs);
    } catch (err) {
      this.#log.error({ transactionId: id, provider: t.provider, reason: (err as Error).message }, 'payment look-up failed');
      throw new AppError(503, 'PROVIDER_UNAVAILABLE', 'The provider could not be reached. The outcome is still unknown, so do not pay this again.');
    }
    return this.#conclude(session.userId, orgId, t, provider, answer, meta);
  }

  /**
   * The same question, asked by SOLVEN itself for a payment it claimed. It uses
   * the same evidence and the same rules, and nobody can trigger it from outside.
   */
  async follow(orgId: string, id: string, meta: RequestMeta): Promise<void> {
    const t = await this.#deps.db.transaction({ orgId }, (tx) => this.#lock(tx, orgId, id));
    if (t.state !== 'EXECUTING' && t.state !== 'OUTCOME_UNKNOWN') return;
    const provider = this.#connections.find(t.provider);
    let answer: LookupResult;
    try {
      if (!provider) throw new Error('its connection is not configured');
      answer = await withTimeout((signal) => provider.lookup(t.id, orgId, signal), provider.timeoutMs);
    } catch (err) {
      this.#log.error({ transactionId: id, provider: t.provider, reason: (err as Error).message }, 'payment look-up failed');
      await this.#deps.db.transaction({ orgId }, (tx) =>
        tx.query(`update transactions set check_failing_since = coalesce(check_failing_since, now()), next_check_at = now() + interval '5 minutes' where id = $1`, [id]),
      );
      return;
    }
    try {
      await this.#conclude(null, orgId, t, provider as PaymentProvider, answer, meta);
    } catch (err) {
      if (!(err instanceof AppError)) throw err;
      // The provider is sure, but the ledger refuses. Only a person can sort that out.
      this.#log.error({ transactionId: id, code: err.code }, 'a confirmed payment could not be recorded');
      await this.#deps.db.transaction({ orgId }, async (tx) => {
        await raiseAlert(tx, orgId, 'payment_not_recorded', id, { reason: err.message });
        await tx.query(`update transactions set next_check_at = now() + interval '1 hour', last_checked_at = now() where id = $1`, [id]);
      });
    }
  }

  /**
   * Run one more step of a payment that is under way, but only if every rule
   * would still allow the payment now. For connections where money leaves in
   * several steps, such as signing in the owner's own wallet.
   */
  async whileAllowed<T>(session: Session, orgId: string, id: string, step: (tx: Tx) => Promise<T>): Promise<T> {
    const result = await inOrganisation(this.#deps, session, orgId, 'transactions:execute', async (tx) => {
      const t = await this.#lock(tx, orgId, id);
      if (t.state !== 'EXECUTING' && t.state !== 'OUTCOME_UNKNOWN') throw wrongState('This payment is not waiting to be sent.');
      const provider = this.#connections.find(t.provider);
      if (!provider) throw new AppError(409, 'PROVIDER_CHANGED', 'The connection for this payment is no longer configured.');
      assertMayExecute(provider);
      await this.#instruction(tx, orgId, t); // the recipient must still be active and unchanged
      const approvals = await tx.query('select 1 from transaction_approvals where transaction_id = $1', [id]);
      const verdict = await evaluate(tx, orgId, t, 'execution', approvals.rowCount ?? 0);
      return verdict.decision === 'APPROVED_BY_POLICY' ? { value: await step(tx) } : { refused: failedChecks(verdict) };
    });
    // Returned rather than thrown, so that the refusing evaluation stays on record.
    if ('refused' in result) throw new AppError(409, 'POLICY_REFUSED', result.refused);
    return result.value;
  }

  list(session: Session, orgId: string, page: { state?: TransactionState | undefined; limit: number }) {
    return inOrganisation(this.#deps, session, orgId, 'transactions:read', (tx) => listTransactions(tx, orgId, page));
  }

  get(session: Session, orgId: string, id: string) {
    return inOrganisation(this.#deps, session, orgId, 'transactions:read', (tx) => transactionDetail(tx, orgId, id));
  }

  // -- internals ---------------------------------------------------------------

  /** Turn a provider's answer into a state, by the same rules whoever asked. `by` is null for SOLVEN itself. */
  async #conclude(by: string | null, orgId: string, t: TransactionRow, provider: PaymentProvider, answer: LookupResult, meta: RequestMeta): Promise<Result & { answer: string }> {
    const said = async (text: string, underWay: boolean) => {
      const age = Date.now() - (t.accepted_at ?? t.executed_at ?? new Date()).getTime();
      const minutes = underWay && age < DAY ? 3 : age < HOUR ? 2 : age < DAY ? 10 : 60;
      await this.#deps.db.transaction({ orgId }, (tx) =>
        tx.query(
          `update transactions set last_checked_at = now(), last_answer = $2, check_failing_since = null, next_check_at = now() + make_interval(mins => $3),
             accepted_at = case when $4 then coalesce(accepted_at, now()) else accepted_at end where id = $1`,
          [t.id, text.slice(0, 500), minutes, underWay],
        ),
      );
    };
    if (answer.status === 'not_found') {
      const age = Date.now() - (t.executed_at?.getTime() ?? Date.now());
      if (age < provider.absenceIsFinalAfterMs || (t.state === 'EXECUTING' && age < STUCK_AFTER_MS)) {
        const text = 'The provider has no record of it yet. It is too soon to be sure, so nothing was changed.';
        await said(text, false);
        return { state: t.state, answer: text };
      }
      const state = await this.#record(by, orgId, t.id, { status: 'failed', reason: 'The provider confirmed it never received this payment.' }, meta);
      return { state, answer: 'The provider never received it. No money moved.' };
    }
    const state = await this.#record(by, orgId, t.id, answer, meta);
    if (answer.status === 'settled') return { state, answer: 'Confirmed. The payment is now in the ledger.' };
    if (answer.status === 'failed') return { state, answer: answer.reason };
    const text = answer.note ?? 'The provider has accepted it but not finished yet.';
    await said(text, answer.underWay ?? true);
    return { state, answer: text };
  }

  /** Let the connection gather what it needs. Changes nothing: a refusal here leaves the payment approved. */
  async #prepare(session: Session, orgId: string, id: string): Promise<((signal: AbortSignal) => Promise<SubmitResult>) | null> {
    const found = await inOrganisation(this.#deps, session, orgId, 'transactions:execute', async (tx) => {
      const t = await this.#lock(tx, orgId, id);
      const provider = this.#connections.find(t.provider);
      // Anything else that is wrong is refused, with its reason, by #start.
      if (!provider?.prepare || t.state !== 'APPROVED') return null;
      assertMayExecute(provider);
      return { provider, instruction: await this.#instruction(tx, orgId, t) };
    });
    if (!found) return null;
    const { provider, instruction } = found;
    try {
      return await withTimeout((signal) => (provider.prepare as NonNullable<PaymentProvider['prepare']>)(instruction, signal), provider.timeoutMs);
    } catch (err) {
      if (err instanceof AppError) throw attributed(err, session.userId, orgId);
      this.#log.error({ transactionId: id, provider: provider.id, reason: (err as Error).message }, 'payment could not be prepared');
      throw new AppError(503, 'PROVIDER_UNAVAILABLE', `${provider.name} could not be reached. Nothing was sent, and the payment is still approved. Please try again.`);
    }
  }

  async #start(
    session: Session,
    orgId: string,
    id: string,
    meta: RequestMeta,
  ): Promise<{ refused: string } | { done: Result } | { send: PaymentInstruction; provider: PaymentProvider }> {
    return inOrganisation(this.#deps, session, orgId, 'transactions:execute', async (tx, member) => {
      const t = await this.#lock(tx, orgId, id);
      const verdict = evaluateExecutionAuthority({ actor: actorOf(member), state: t.state });
      if (!verdict.allowed) throw new AppError(409, 'EXECUTION_REFUSED', verdict.reason);
      const external = t.kind === 'external_payment';
      const provider = external ? this.#connections.find(t.provider) : undefined;
      if (external) {
        const route = await this.#connections.route(tx, orgId, t.source_account_id, t.currency);
        if (!provider || t.provider_mode !== provider.mode || route.provider !== provider || route.feeAccountId !== t.fee_account_id) {
          throw new AppError(409, 'PROVIDER_CHANGED', 'The payment connection has changed since this was proposed. Cancel it and propose it again.');
        }
        assertMayExecute(provider);
      }
      const send = external ? await this.#instruction(tx, orgId, t) : null;
      const approvals = await tx.query('select 1 from transaction_approvals where transaction_id = $1', [id]);
      const result = await evaluate(tx, orgId, t, 'execution', approvals.rowCount ?? 0);
      if (result.decision !== 'APPROVED_BY_POLICY') return { refused: failedChecks(result) };
      await this.#move(tx, orgId, id, 'EXECUTING', session.userId, 'Execution started', { stamp: 'executed_at' });
      await tx.query(`update transactions set next_check_at = now() + interval '1 minute' where id = $1`, [id]);
      await audit(tx, meta, {
        orgId,
        userId: session.userId,
        action: 'transaction.execution_started',
        targetType: 'transaction',
        targetId: id,
        detail: { provider: t.provider, mode: t.provider_mode },
      });
      if (send && provider) return { send, provider };
      const type = (await lockAccounts(tx, orgId, [t.source_account_id])).get(t.source_account_id)?.type;
      if (!type) throw notFound('Account');
      const lines = internalTransferLines({
        type,
        sourceAccountId: t.source_account_id,
        destinationAccountId: t.destination_account_id,
        amount: BigInt(t.amount),
        currency: t.currency,
      });
      await insertEntry(tx, { orgId, kind: 'transfer', description: t.reference, postedBy: session.userId, transactionId: id, lines });
      return { done: await this.#move(tx, orgId, id, 'SETTLED', session.userId, 'Posted to the ledger', { stamp: 'finished_at' }) };
    }).catch(ledgerRefusal);
  }

  /** Write down an outcome. The ledger changes only when the provider confirmed the money moved. */
  async #record(by: string | null, orgId: string, id: string, outcome: Outcome, meta: RequestMeta): Promise<TransactionState> {
    return this.#deps.db
      .transaction({ orgId, ...(by ? { userId: by } : {}) }, async (tx) => {
        const t = await this.#lock(tx, orgId, id);
        if (t.state !== 'EXECUTING' && t.state !== 'OUTCOME_UNKNOWN') return t.state; // someone else recorded it first
        const note = (action: string, detail: Record<string, unknown>) =>
          audit(tx, meta, { orgId, userId: by ?? undefined, action, targetType: 'transaction', targetId: id, detail });
        switch (outcome.status) {
          case 'settled': {
            const fee = t.fee_account_id && outcome.fee ? { accountId: t.fee_account_id, amount: outcome.fee } : undefined;
            if (outcome.fee && !fee) throw new Error('The provider reported a fee for a payment that has none.');
            await lockAccounts(tx, orgId, [t.source_account_id, t.destination_account_id, ...(fee ? [fee.accountId] : [])]);
            const lines = externalPaymentLines({
              sourceAccountId: t.source_account_id,
              destinationAccountId: t.destination_account_id,
              amount: BigInt(t.amount),
              currency: t.currency,
              ...(fee ? { fee } : {}),
            });
            await insertEntry(tx, { orgId, kind: 'payment', description: t.reference, postedBy: by, transactionId: id, lines });
            if (!by) await raiseAlert(tx, orgId, 'payment_confirmed', id);
            await note('transaction.settled', { providerReference: outcome.reference, ...(fee ? { fee: fee.amount.toString() } : {}) });
            const extra = { provider_reference: outcome.reference, ...(fee ? { fee_paid: fee.amount.toString() } : {}), stamp: 'finished_at' as const };
            return (await this.#move(tx, orgId, id, 'SETTLED', by, 'Confirmed by the provider', extra)).state;
          }
          case 'failed':
            if (!by) await raiseAlert(tx, orgId, 'payment_failed', id);
            await note('transaction.failed', { reason: outcome.reason });
            return (await this.#move(tx, orgId, id, 'FAILED', by, outcome.reason, { outcome_note: outcome.reason, stamp: 'finished_at' })).state;
          case 'accepted':
            await tx.query('update transactions set provider_reference = $3 where org_id = $1 and id = $2', [orgId, id, outcome.reference]);
            return t.state;
          default: {
            if (t.state !== 'EXECUTING') return t.state;
            const reason = outcome.status === 'unknown' ? outcome.reason : 'The provider has no record of it yet.';
            await note('transaction.outcome_unknown', { reason });
            return (await this.#move(tx, orgId, id, 'OUTCOME_UNKNOWN', by, reason, { outcome_note: reason })).state;
          }
        }
      })
      .catch(ledgerRefusal);
  }

  /** Returns the version of the recipient's account details that the proposal is for. */
  async #checkParties(tx: Tx, orgId: string, p: Proposal, amount: Money): Promise<number | null> {
    if (p.sourceAccountId === p.destinationAccountId) throw new AppError(422, 'SAME_ACCOUNT', 'Choose two different accounts.');
    const accounts = await lockAccounts(tx, orgId, [p.sourceAccountId, p.destinationAccountId]);
    for (const id of [p.sourceAccountId, p.destinationAccountId]) {
      const a = accounts.get(id);
      if (!a) throw notFound('Account');
      if (a.currency !== amount.currency) throw new AppError(422, 'CURRENCY_MISMATCH', `${a.name} is a ${a.currency} account, not ${amount.currency}.`);
    }
    if (p.kind === 'internal_transfer') {
      if (p.beneficiaryId) throw new AppError(422, 'UNEXPECTED_RECIPIENT', 'A transfer between your own accounts has no recipient.');
      return null;
    }
    const { rows } = await tx.query<{ currency: string; status: string; details_version: number }>(
      'select currency, status, details_version from beneficiaries where org_id = $1 and id = $2',
      [orgId, p.beneficiaryId ?? null],
    );
    if (!rows[0]) throw notFound('Recipient');
    if (rows[0].status !== 'active') throw new AppError(409, 'RECIPIENT_DISABLED', 'This recipient is disabled.');
    if (rows[0].currency !== amount.currency) throw new AppError(422, 'CURRENCY_MISMATCH', `This recipient is paid in ${rows[0].currency}.`);
    return rows[0].details_version;
  }

  /**
   * People approve a payment to particular account details. If those have been
   * changed since, the approval is for something else and no longer counts.
   */
  async #sameRecipientDetails(tx: Tx, t: TransactionRow): Promise<void> {
    if (!t.beneficiary_id) return;
    const { rows } = await tx.query<{ details_version: number }>('select details_version from beneficiaries where id = $1', [t.beneficiary_id]);
    if (rows[0]?.details_version !== t.beneficiary_version) {
      throw new AppError(
        409,
        'RECIPIENT_CHANGED',
        "The recipient's account details were changed after this payment was proposed. Cancel it, check the new details, and propose it again.",
        {
          type: 'payments.recipient_changed',
          severity: 'warning',
          detail: { transactionId: t.id, beneficiaryId: t.beneficiary_id },
        },
      );
    }
  }

  async #instruction(tx: Tx, orgId: string, t: TransactionRow): Promise<PaymentInstruction> {
    await this.#sameRecipientDetails(tx, t);
    return {
      idempotencyKey: t.id,
      orgId,
      sourceAccountId: t.source_account_id,
      amount: money(BigInt(t.amount), t.currency),
      feeLimit: BigInt(t.fee_limit),
      reference: t.reference,
      beneficiary: await this.#recipient(tx, orgId, t.beneficiary_id as string),
    };
  }

  async #recipient(tx: Tx, orgId: string, id: string) {
    const { rows } = await tx.query<{ name: string; country: string; details_envelope: string; status: string }>(
      'select name, country, details_envelope, status from beneficiaries where org_id = $1 and id = $2',
      [orgId, id],
    );
    const b = rows[0];
    if (b?.status !== 'active') throw new AppError(409, 'RECIPIENT_DISABLED', 'This recipient is disabled.');
    return { name: b.name, country: b.country, accountNumber: open(this.#keyring, b.details_envelope, secretContext.beneficiary(orgId, id)) };
  }

  async #lock(tx: Tx, orgId: string, id: string): Promise<TransactionRow> {
    const { rows } = await tx.query<TransactionRow>(`select ${COLUMNS} from transactions where org_id = $1 and id = $2 for update`, [orgId, id]);
    if (!rows[0]) throw notFound('Transaction');
    return rows[0];
  }

  async #decide(tx: Tx, orgId: string, t: TransactionRow, actorId: string): Promise<TransactionState> {
    const result = await evaluate(tx, orgId, t, 'proposal', 0);
    const to = stateForDecision(result.decision);
    if (to === t.state) return to;
    const stamp: Stamp | undefined = to === 'APPROVED' ? 'authorised_at' : to === 'BLOCKED' || to === 'REJECTED' ? 'finished_at' : undefined;
    const reason = failedChecks(result) || 'Within pre-authorised limits';
    return (await this.#move(tx, orgId, t.id, to, actorId, reason, { required_approvals: result.requiredApprovals, ...(stamp ? { stamp } : {}) })).state;
  }

  async #event(tx: Tx, orgId: string, id: string, to: TransactionState, actorId: string | null, reason: string): Promise<void> {
    await tx.query('insert into transaction_events (org_id, transaction_id, to_state, actor_id, reason) values ($1, $2, $3, $4, $5)', [
      orgId,
      id,
      to,
      actorId,
      reason.slice(0, 500),
    ]);
  }

  async #move(tx: Tx, orgId: string, id: string, to: TransactionState, actorId: string | null, reason: string, extra: Extra = {}): Promise<Result> {
    const { stamp, ...values } = extra;
    const columns = Object.keys(values) as (keyof typeof values)[]; // names come from the Extra type, never from a request
    const sets = ['state = $3', ...columns.map((c, i) => `${c} = $${i + 4}`), ...(stamp ? [`${stamp} = now()`] : [])];
    await tx.query(`update transactions set ${sets.join(', ')} where org_id = $1 and id = $2`, [orgId, id, to, ...columns.map((c) => values[c])]);
    await this.#event(tx, orgId, id, to, actorId, reason);
    return { state: to };
  }
}

async function withTimeout<T>(fn: (signal: AbortSignal) => Promise<T>, limitMs = PROVIDER_TIMEOUT_MS): Promise<T> {
  const signal = AbortSignal.timeout(limitMs);
  const expired = new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(new Error('provider timed out')), { once: true }));
  return Promise.race([fn(signal), expired]);
}
