import { money, type PolicyResult, type RiskAssessment, type TransactionKind, type TransactionState, toDTO } from '@solven/core';
import { bitcoinPaymentView } from '../bitcoin/views.js';
import type { Tx } from '../db.js';
import { notFound } from '../errors.js';

const SELECT = `select t.id, t.kind, t.state, t.amount::text, t.currency, t.reference, t.provider, t.provider_mode, t.required_approvals, t.provider_reference, t.outcome_note, t.fee_limit::text, t.fee_paid::text, t.last_checked_at, t.last_answer,
    t.created_at, t.executed_at, t.finished_at, t.initiated_by, u.display_name as initiated_by_name, r.display_name as reviewed_by_name,
    s.name as source_name, d.name as destination_name, b.name as beneficiary_name, b.account_hint,
    (select count(*)::int from transaction_approvals a where a.transaction_id = t.id) as approvals,
    (select e.number::int from journal_entries e where e.transaction_id = t.id) as entry_number
  from transactions t join users u on u.id = t.initiated_by left join users r on r.id = t.reviewed_by
  join ledger_accounts s on s.id = t.source_account_id join ledger_accounts d on d.id = t.destination_account_id
  left join beneficiaries b on b.id = t.beneficiary_id`;

interface ViewRow {
  id: string;
  kind: TransactionKind;
  state: TransactionState;
  amount: string;
  currency: string;
  reference: string;
  provider: string;
  provider_mode: 'internal' | 'simulated' | 'sandbox' | 'live';
  required_approvals: number;
  provider_reference: string | null;
  outcome_note: string | null;
  fee_limit: string;
  fee_paid: string | null;
  last_checked_at: Date | null;
  last_answer: string | null;
  created_at: Date;
  executed_at: Date | null;
  finished_at: Date | null;
  initiated_by: string;
  initiated_by_name: string;
  reviewed_by_name: string | null;
  source_name: string;
  destination_name: string;
  beneficiary_name: string | null;
  account_hint: string | null;
  approvals: number;
  entry_number: number | null;
}

const at = (d: Date | null) => d?.toISOString() ?? null;

function view(r: ViewRow) {
  return {
    id: r.id,
    kind: r.kind,
    state: r.state,
    amount: toDTO(money(BigInt(r.amount), r.currency)),
    feeLimit: r.fee_limit === '0' ? null : toDTO(money(BigInt(r.fee_limit), r.currency)),
    feePaid: r.fee_paid === null ? null : toDTO(money(BigInt(r.fee_paid), r.currency)),
    reference: r.reference,
    provider: r.provider,
    providerMode: r.provider_mode,
    providerReference: r.provider_reference,
    outcomeNote: r.outcome_note,
    lastCheckedAt: at(r.last_checked_at),
    lastAnswer: r.last_answer,
    initiatedBy: { id: r.initiated_by, name: r.initiated_by_name },
    reviewedBy: r.reviewed_by_name,
    source: r.source_name,
    destination: r.destination_name,
    beneficiary: r.beneficiary_name ? `${r.beneficiary_name} (${r.account_hint})` : null,
    requiredApprovals: r.required_approvals,
    approvalCount: r.approvals,
    entryNumber: r.entry_number,
    createdAt: r.created_at.toISOString(),
    executedAt: at(r.executed_at),
    finishedAt: at(r.finished_at),
  };
}

export async function listTransactions(tx: Tx, orgId: string, page: { state?: TransactionState | undefined; limit: number }) {
  const { rows } = await tx.query<ViewRow>(`${SELECT} where t.org_id = $1 and ($2::text is null or t.state = $2) order by t.created_at desc, t.id limit $3`, [
    orgId,
    page.state ?? null,
    page.limit,
  ]);
  return rows.map(view);
}

/** The complete, human-readable record: who, what, which checks, who approved, what happened. */
export async function transactionDetail(tx: Tx, orgId: string, id: string) {
  const { rows } = await tx.query<ViewRow>(`${SELECT} where t.org_id = $1 and t.id = $2`, [orgId, id]);
  if (!rows[0]) throw notFound('Transaction');
  const history = await tx.query<{ seq: number; from_state: string | null; to_state: string; reason: string; actor: string; occurred_at: Date }>(
    `select e.seq, e.from_state, e.to_state, e.reason, coalesce(u.display_name, 'SOLVEN') as actor, e.occurred_at
     from transaction_events e left join users u on u.id = e.actor_id where e.transaction_id = $1 order by e.seq`,
    [id],
  );
  const approvals = await tx.query<{ name: string; note: string | null; approved_at: Date }>(
    'select u.display_name as name, a.note, a.approved_at from transaction_approvals a join users u on u.id = a.user_id where a.transaction_id = $1 order by a.approved_at',
    [id],
  );
  const evaluations = await tx.query<{ stage: string; decision: string; checks: PolicyResult['checks']; risk: RiskAssessment | null; evaluated_at: Date }>(
    'select stage, decision, checks, risk, evaluated_at from policy_evaluations where transaction_id = $1 order by id desc limit 1',
    [id],
  );
  const e = evaluations.rows[0];
  const bitcoin = rows[0].provider.startsWith('bitcoin-') ? await bitcoinPaymentView(tx, id, rows[0].currency) : null;
  return {
    ...view(rows[0]),
    bitcoin,
    history: history.rows.map((h) => ({ seq: h.seq, from: h.from_state, to: h.to_state, reason: h.reason, actor: h.actor, at: h.occurred_at.toISOString() })),
    approvals: approvals.rows.map((a) => ({ name: a.name, note: a.note, at: a.approved_at.toISOString() })),
    evaluation: e
      ? {
          stage: e.stage,
          decision: e.decision,
          at: e.evaluated_at.toISOString(),
          checks: e.checks.map((c) => ({ id: c.id, passed: c.passed, message: c.message })),
          risk: e.risk ? { level: e.risk.level, score: e.risk.score, factors: e.risk.factors.map((f) => ({ code: f.code, explanation: f.explanation })) } : null,
        }
      : null,
  };
}
