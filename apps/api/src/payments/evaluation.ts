import {
  assessTransferRisk,
  type ComplianceStatus,
  evaluateTransferPolicy,
  isRole,
  money,
  type PolicyResult,
  type RiskAssessment,
  ROLE_PERMISSIONS,
  type TransactionKind,
  type TransactionState,
  type TransferPolicy,
} from '@solven/core';
import { readPlatform } from '../controls.js';
import type { Tx } from '../db.js';
import { notFound } from '../errors.js';
import { balanceOf, HOLDING_STATES, heldFrom, lockAccounts } from '../ledger.js';

export interface TransactionRow {
  id: string;
  kind: TransactionKind;
  source_account_id: string;
  destination_account_id: string;
  beneficiary_id: string | null;
  amount: string;
  currency: string;
  reference: string;
  provider: string;
  provider_mode: string;
  request_fingerprint: string;
  fee_limit: string;
  fee_account_id: string | null;
  beneficiary_version: number | null;
  initiated_by: string;
  state: TransactionState;
  required_approvals: number;
  reviewed_by: string | null;
  executed_at: Date | null;
  accepted_at: Date | null;
  provider_reference: string | null;
}

export const failedChecks = (r: PolicyResult) =>
  r.checks
    .filter((c) => !c.passed)
    .map((c) => c.message)
    .join(' ');

/** No screening provider exists yet, so a payment of real money can never be reported as clear. */
function complianceStatus(t: TransactionRow): ComplianceStatus {
  return ['internal', 'simulated', 'sandbox'].includes(t.provider_mode) ? 'NOT_REQUIRED' : 'UNAVAILABLE';
}

/**
 * Gather every fact inside the caller's transaction, ask the policy engine, and
 * keep its answer. The accounts stay locked until that transaction ends, so two
 * payments can never both spend the same balance or the same daily limit.
 */
export async function evaluate(tx: Tx, orgId: string, t: TransactionRow, stage: 'proposal' | 'review' | 'execution', approvals: number): Promise<PolicyResult> {
  const accounts = await lockAccounts(tx, orgId, [t.source_account_id, t.destination_account_id]);
  const freezes = await tx.query<{ scope: string; target_id: string | null }>('select scope, target_id from execution_freezes where org_id = $1 and lifted_at is null', [orgId]);
  const frozen = (scope: string, target: string | null) => freezes.rows.some((f) => f.scope === scope && f.target_id === target);
  const platform = await readPlatform(tx);
  const facts = (id: string) => {
    const a = accounts.get(id);
    return a ? { id, currency: a.currency, type: a.type, status: frozen('account', id) ? ('frozen' as const) : a.status } : null;
  };
  const amount = money(BigInt(t.amount), t.currency);
  const { policy, role } = await currentRules(tx, orgId, t);
  const usage = await tx.query<{ used: string }>(
    `select coalesce(sum(amount + coalesce(fee_paid, fee_limit)), 0)::text as used from transactions where source_account_id = $1 and id <> $2 and state = any($3)
       and coalesce(executed_at, authorised_at) >= date_trunc('day', now() at time zone 'UTC') at time zone 'UTC'`,
    [t.source_account_id, t.id, [...HOLDING_STATES, 'SETTLED']],
  );
  const risk = await assessRisk(tx, t, amount.amount, accounts.get(t.destination_account_id)?.created_at);
  const result = evaluateTransferPolicy({
    policy,
    actor: { kind: 'user', id: t.initiated_by, permissions: role && isRole(role) ? ROLE_PERMISSIONS[role] : new Set() },
    intent: { sourceAccountId: t.source_account_id, destinationAccountId: t.destination_account_id, amount, kind: t.kind, feeLimit: BigInt(t.fee_limit) },
    controls: { globalFreeze: platform.globalFreeze, readOnly: platform.readOnly, orgFreeze: frozen('organisation', null), providerFrozen: frozen('provider', t.provider) },
    source: facts(t.source_account_id),
    destination: facts(t.destination_account_id),
    sourceAvailable: (await balanceOf(tx, t.source_account_id)) - (await heldFrom(tx, t.source_account_id, t.id)),
    usedToday: BigInt(usage.rows[0]?.used ?? '0'),
    risk,
    compliance: complianceStatus(t),
    existingApprovals: approvals,
    reviewCleared: t.reviewed_by !== null,
  });
  await tx.query(
    `insert into policy_evaluations (org_id, transaction_id, stage, decision, required_approvals, checks, risk, engine_version, policy_version)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [orgId, t.id, stage, result.decision, result.requiredApprovals, JSON.stringify(result.checks), JSON.stringify(risk), result.engineVersion, result.policyVersion],
  );
  return result;
}

async function currentRules(tx: Tx, orgId: string, t: TransactionRow): Promise<{ policy: TransferPolicy; role: string | undefined }> {
  const limits = await tx.query<{ version: number; per_transaction_max: string; daily_max: string; auto_approve_max: string; dual_approval_min: string }>(
    `select version, per_transaction_max::text, daily_max::text, auto_approve_max::text, dual_approval_min::text
     from transfer_limits where org_id = $1 and currency = $2 order by version desc limit 1`,
    [orgId, t.currency],
  );
  // Whoever started it must still be allowed to when it is carried out.
  const member = await tx.query<{ role: string }>('select role from organisation_members where org_id = $1 and user_id = $2', [orgId, t.initiated_by]);
  const role = member.rows[0]?.role;
  const l = limits.rows[0];
  if (!l) return { role, policy: { version: 'none', limits: {} } };
  const forCurrency = {
    perTransactionMax: BigInt(l.per_transaction_max),
    dailyMax: BigInt(l.daily_max),
    userAutoApproveMax: BigInt(l.auto_approve_max),
    agentAutomationMax: 0n, // no agent may execute anything yet
    dualApprovalMin: BigInt(l.dual_approval_min),
  };
  return { role, policy: { version: `${t.currency}/${l.version}`, limits: { [t.currency]: forCurrency } } };
}

async function assessRisk(tx: Tx, t: TransactionRow, amount: bigint, accountCreatedAt: Date | undefined): Promise<RiskAssessment> {
  const toRecipient = t.beneficiary_id ? 'beneficiary_id = $2' : 'destination_account_id = $2';
  const { rows } = await tx.query<{ now: Date; sample: number; median: string; to_recipient: number; hour: number; day: number }>(
    `select now(), count(*) filter (where state = 'SETTLED')::int as sample,
            coalesce(percentile_disc(0.5) within group (order by amount) filter (where state = 'SETTLED'), 0)::text as median,
            count(*) filter (where state = 'SETTLED' and ${toRecipient})::int as to_recipient,
            count(*) filter (where state not in ('REJECTED', 'BLOCKED', 'CANCELLED') and created_at > now() - interval '1 hour')::int as hour,
            count(*) filter (where state not in ('REJECTED', 'BLOCKED', 'CANCELLED') and created_at > now() - interval '24 hours')::int as day
     from transactions where source_account_id = $1 and id <> $3`,
    [t.source_account_id, t.beneficiary_id ?? t.destination_account_id, t.id],
  );
  const r = rows[0] as (typeof rows)[0];
  let recipient = { createdAt: accountCreatedAt ?? r.now, detailsChangedAt: null as Date | null };
  if (t.beneficiary_id) {
    const b = await tx.query<{ created_at: Date; details_changed_at: Date | null }>('select created_at, details_changed_at from beneficiaries where id = $1', [t.beneficiary_id]);
    if (!b.rows[0]) throw notFound('Recipient');
    recipient = { createdAt: b.rows[0].created_at, detailsChangedAt: b.rows[0].details_changed_at };
  }
  return assessTransferRisk({
    now: r.now,
    amount,
    history: { sampleSize: r.sample, medianAmount: BigInt(r.median) },
    destination: { ...recipient, previousTransfersFromSource: r.to_recipient },
    velocity: { countLastHour: r.hour, countLast24h: r.day },
  });
}
