import type { AccountType } from './ledger.js';
import type { Money } from './money.js';
import { formatMoney, money } from './money.js';
import type { AutonomyLevel, Permission } from './permissions.js';
import type { RiskAssessment } from './risk.js';
import type { TransactionState } from './transaction-state.js';

/**
 * SOLVEN deterministic transfer policy engine.
 *
 * This is the financial authority. It is a pure function of explicit inputs:
 * no I/O, no clock reads, no model calls. AI output can only ever reach it as
 * a *proposal* (the `intent`), and the engine treats the proposer's identity
 * and autonomy level as inputs to deny or escalate — never to relax controls.
 *
 * Fail closed: any `undefined` input means "the caller could not obtain this
 * fact" and yields DATA_UNAVAILABLE; it is never interpreted as "fine".
 */
export const POLICY_ENGINE_VERSION = 'transfer-policy/3';

/**
 * internal_transfer  between two of the organisation's own ledger accounts
 * external_payment   leaves the organisation: out of an ASSET account, against
 *                    the LIABILITY it settles or the EXPENSE it is for
 */
export type TransactionKind = 'internal_transfer' | 'external_payment';

export type PolicyDecision = 'APPROVED_BY_POLICY' | 'REQUIRES_HUMAN_APPROVAL' | 'BLOCKED_BY_POLICY' | 'REJECTED' | 'REVIEW_REQUIRED' | 'DATA_UNAVAILABLE';

type Effect = 'BLOCK' | 'REJECT' | 'DATA' | 'REVIEW' | 'APPROVAL';

export interface PolicyCheck {
  readonly id: string;
  readonly passed: boolean;
  readonly effect: Effect | null; // null when passed
  readonly message: string;
}

export interface Actor {
  readonly kind: 'user' | 'agent';
  readonly id: string;
  readonly permissions: ReadonlySet<Permission>;
  /** Required for agents. */
  readonly autonomyLevel?: AutonomyLevel;
  readonly suspended?: boolean;
}

export interface CurrencyLimits {
  /** Hard cap per transaction (minor units). */
  readonly perTransactionMax: bigint;
  /** Hard cap on the sum of outgoing transfers per source account per UTC day. */
  readonly dailyMax: bigint;
  /** A user with transactions:execute may self-authorise LOW-risk transfers up to this. 0 = never. */
  readonly userAutoApproveMax: bigint;
  /** A level-4 agent workflow may execute LOW-risk transfers up to this. 0 = never. */
  readonly agentAutomationMax: bigint;
  /** At or above this, two distinct human approvals are required. */
  readonly dualApprovalMin: bigint;
}

export interface TransferPolicy {
  readonly version: string;
  readonly limits: Readonly<Record<string, CurrencyLimits>>;
}

export interface AccountFacts {
  readonly id: string;
  readonly currency: string;
  readonly type: AccountType;
  readonly status: 'active' | 'frozen' | 'closed';
}

export type ComplianceStatus = 'CLEAR' | 'NOT_REQUIRED' | 'POSSIBLE_MATCH' | 'HIT' | 'UNAVAILABLE';

export interface TransferPolicyInput {
  readonly policy: TransferPolicy;
  readonly actor: Actor;
  readonly intent: {
    readonly sourceAccountId: string;
    readonly destinationAccountId: string;
    readonly amount: Money;
    readonly kind?: TransactionKind;
    /**
     * The most that may be paid in network fees on top of the amount, minor
     * units. It counts towards every limit and must be covered by the balance.
     */
    readonly feeLimit?: bigint;
  };
  readonly controls:
    | {
        readonly globalFreeze: boolean;
        readonly orgFreeze: boolean;
        readonly readOnly: boolean;
        readonly providerFrozen: boolean;
      }
    | undefined;
  /** null = looked up and does not exist; undefined = could not look up. */
  readonly source: AccountFacts | null | undefined;
  readonly destination: AccountFacts | null | undefined;
  /** Source available balance in its normal sense, minor units. */
  readonly sourceAvailable: bigint | undefined;
  /** Outgoing amount already committed today from the source, excluding this transfer. */
  readonly usedToday: bigint | undefined;
  readonly risk: RiskAssessment | undefined;
  readonly compliance: ComplianceStatus | undefined;
  /** For level-4 agents only: configured automation guardrails. */
  readonly automation?: { readonly recipientAllowlisted: boolean; readonly withinTimeWindow: boolean };
  /** Distinct valid human approvals already recorded (0 at proposal time). */
  readonly existingApprovals: number;
  /**
   * A qualified person has examined this transaction's risk or screening result
   * and allowed it to go on. It answers a REVIEW, never a BLOCK, and the
   * transaction still needs its normal human approvals.
   */
  readonly reviewCleared?: boolean;
}

export interface PolicyResult {
  readonly decision: PolicyDecision;
  readonly requiredApprovals: number;
  readonly checks: readonly PolicyCheck[];
  readonly engineVersion: string;
  readonly policyVersion: string;
}

const PRECEDENCE: ReadonlyArray<[Effect, PolicyDecision]> = [
  ['BLOCK', 'BLOCKED_BY_POLICY'],
  ['REJECT', 'REJECTED'],
  ['DATA', 'DATA_UNAVAILABLE'],
  ['REVIEW', 'REVIEW_REQUIRED'],
  ['APPROVAL', 'REQUIRES_HUMAN_APPROVAL'],
];

export function evaluateTransferPolicy(input: TransferPolicyInput): PolicyResult {
  const checks: PolicyCheck[] = [];
  const pass = (id: string, message: string) => checks.push({ id, passed: true, effect: null, message });
  const fail = (id: string, effect: Effect, message: string) => checks.push({ id, passed: false, effect, message });

  const { actor, intent, controls, source, destination, policy } = input;
  const amt = intent.amount;
  const feeLimit = intent.feeLimit ?? 0n;
  const total = amt.amount + feeLimit;
  const fmt = (v: bigint) => `${formatMoney(money(v, amt.currency))} ${amt.currency}`;

  // 1. Emergency controls — evaluated first and never overridable.
  if (!controls) {
    fail('controls', 'DATA', 'Emergency control state could not be read.');
  } else {
    if (controls.globalFreeze) fail('controls.global_freeze', 'BLOCK', 'Platform-wide execution freeze is active.');
    if (controls.orgFreeze) fail('controls.org_freeze', 'BLOCK', 'Organisation execution freeze is active.');
    if (controls.readOnly) fail('controls.read_only', 'BLOCK', 'System is in read-only emergency mode.');
    if (controls.providerFrozen) fail('controls.provider_freeze', 'BLOCK', 'The execution provider is frozen.');
    if (!controls.globalFreeze && !controls.orgFreeze && !controls.readOnly && !controls.providerFrozen) {
      pass('controls', 'No freeze or read-only control active.');
    }
  }

  // 2. Actor authority.
  if (actor.kind === 'agent') {
    if (actor.suspended) fail('actor.agent_suspended', 'BLOCK', 'Agent is suspended.');
    if (actor.autonomyLevel === undefined) fail('actor.autonomy_level', 'BLOCK', 'Agent has no autonomy level configured.');
    else if (actor.autonomyLevel < 2) fail('actor.autonomy_level', 'BLOCK', `Autonomy level ${actor.autonomyLevel} cannot propose transactions.`);
  }
  if (!actor.permissions.has('transactions:propose')) {
    fail('actor.permission', 'BLOCK', 'Actor lacks transactions:propose.');
  } else {
    pass('actor.permission', 'Actor holds transactions:propose.');
  }

  // 3. Request validity.
  if (amt.amount <= 0n) fail('intent.amount_positive', 'REJECT', 'Amount must be positive.');
  else pass('intent.amount_positive', 'Amount is positive.');
  if (feeLimit < 0n) fail('intent.fee_limit', 'REJECT', 'The fee limit cannot be negative.');
  else if (feeLimit > 0n) pass('intent.fee_limit', `Includes up to ${fmt(feeLimit)} in network fees.`);
  if (intent.sourceAccountId === intent.destinationAccountId) {
    fail('intent.distinct_accounts', 'REJECT', 'Source and destination are the same account.');
  }

  const accountCheck = (label: 'source' | 'destination', a: AccountFacts | null | undefined) => {
    if (a === undefined) return fail(`${label}.exists`, 'DATA', `${label} account could not be loaded.`);
    if (a === null) return fail(`${label}.exists`, 'REJECT', `${label} account does not exist in this organisation.`);
    if (a.status !== 'active') return fail(`${label}.status`, 'REJECT', `${label} account is ${a.status}.`);
    if (a.currency !== amt.currency) return fail(`${label}.currency`, 'REJECT', `${label} account currency ${a.currency} does not match ${amt.currency}.`);
    pass(`${label}.valid`, `${label} account is active and denominated in ${amt.currency}.`);
  };
  accountCheck('source', source);
  accountCheck('destination', destination);
  if (source && destination) {
    if (intent.kind === 'external_payment') {
      if (source.type !== 'ASSET' || (destination.type !== 'LIABILITY' && destination.type !== 'EXPENSE')) {
        fail('intent.account_types', 'REJECT', 'A payment leaves an ASSET account and is recorded against a LIABILITY or EXPENSE account.');
      }
    } else if (source.type !== destination.type) {
      fail('intent.account_types', 'REJECT', `Cannot transfer between ${source.type} and ${destination.type} accounts.`);
    }
  }

  // 4. Limits (deny by default when no limit exists for the currency).
  const limits = policy.limits[amt.currency];
  if (!limits) {
    fail('limits.configured', 'BLOCK', `No transfer limits configured for ${amt.currency}; transfers are denied by default.`);
  } else {
    if (total > limits.perTransactionMax) fail('limits.per_transaction', 'BLOCK', `Amount exceeds per-transaction limit of ${fmt(limits.perTransactionMax)}.`);
    else pass('limits.per_transaction', `Within per-transaction limit of ${fmt(limits.perTransactionMax)}.`);
    if (input.usedToday === undefined) fail('limits.daily', 'DATA', 'Daily usage could not be computed.');
    else if (input.usedToday + total > limits.dailyMax)
      fail('limits.daily', 'BLOCK', `Would exceed daily limit of ${fmt(limits.dailyMax)} (already used ${fmt(input.usedToday)}).`);
    else pass('limits.daily', `Within daily limit of ${fmt(limits.dailyMax)}.`);
  }

  // 5. Funds.
  if (input.sourceAvailable === undefined) fail('funds.available', 'DATA', 'Source balance could not be determined.');
  else if (input.sourceAvailable < total) fail('funds.available', 'REJECT', `Insufficient funds: available ${fmt(input.sourceAvailable)}.`);
  else pass('funds.available', 'Sufficient ledger balance.');

  // 6. Compliance screening — never assumed clear.
  switch (input.compliance) {
    case undefined:
    case 'UNAVAILABLE':
      fail('compliance', 'DATA', 'Compliance screening result unavailable; transfer cannot proceed.');
      break;
    case 'HIT':
      fail('compliance', 'BLOCK', 'Compliance screening returned a confirmed hit.');
      break;
    case 'POSSIBLE_MATCH':
      if (input.reviewCleared) pass('compliance', 'Possible screening match was examined and cleared by a person.');
      else fail('compliance', 'REVIEW', 'Compliance screening returned a possible match requiring qualified human review.');
      break;
    case 'CLEAR':
      pass('compliance', 'Compliance screening clear.');
      break;
    case 'NOT_REQUIRED':
      pass('compliance', 'Compliance screening not required for this transfer type under current rules.');
      break;
  }

  // 7. Risk.
  const risk = input.risk;
  if (!risk) fail('risk', 'DATA', 'Risk assessment unavailable.');
  else if (risk.level === 'HIGH' && input.reviewCleared) pass('risk', `High risk (score ${risk.score}) was examined and cleared by a person; approval is still required.`);
  else if (risk.level === 'HIGH') fail('risk', 'REVIEW', `High risk (score ${risk.score}): ${risk.factors.map((f) => f.code).join(', ')}.`);
  else pass('risk', `Risk ${risk.level} (score ${risk.score}).`);

  // 8. Human approval requirement.
  let requiredApprovals = 0;
  if (limits && risk) {
    let autoAllowed = false;
    let why = '';
    if (risk.level !== 'LOW') {
      why = `risk is ${risk.level}`;
    } else if (actor.kind === 'user') {
      autoAllowed = actor.permissions.has('transactions:execute') && total <= limits.userAutoApproveMax;
      why = autoAllowed ? '' : `amount above user self-authorisation limit of ${fmt(limits.userAutoApproveMax)} or actor lacks transactions:execute`;
    } else if (actor.autonomyLevel === 4) {
      const a = input.automation;
      autoAllowed = !!a && a.recipientAllowlisted && a.withinTimeWindow && actor.permissions.has('transactions:execute') && total <= limits.agentAutomationMax;
      why = autoAllowed ? '' : 'level-4 automation guardrails (allowlist, time window, automation limit) not all satisfied';
    } else {
      why = `agent autonomy level ${actor.autonomyLevel ?? 'unset'} requires human approval`;
    }
    if (!autoAllowed) {
      requiredApprovals = total >= limits.dualApprovalMin ? 2 : 1;
      if (input.existingApprovals >= requiredApprovals) {
        pass('approval', `${input.existingApprovals} of ${requiredApprovals} required human approvals recorded.`);
      } else {
        fail('approval', 'APPROVAL', `Requires ${requiredApprovals} human approval(s): ${why}.`);
      }
    } else {
      pass('approval', 'Within pre-authorised limits; no human approval required.');
    }
  }

  const failed = new Set(checks.filter((c) => !c.passed).map((c) => c.effect));
  const decision = PRECEDENCE.find(([e]) => failed.has(e))?.[1] ?? 'APPROVED_BY_POLICY';
  return { decision, requiredApprovals, checks, engineVersion: POLICY_ENGINE_VERSION, policyVersion: policy.version };
}

/** Map a policy decision to the lifecycle state a newly evaluated transaction enters. */
export function stateForDecision(d: PolicyDecision): TransactionState {
  switch (d) {
    case 'APPROVED_BY_POLICY':
      return 'APPROVED';
    case 'REQUIRES_HUMAN_APPROVAL':
      return 'AWAITING_APPROVAL';
    case 'BLOCKED_BY_POLICY':
      return 'BLOCKED';
    case 'REJECTED':
      return 'REJECTED';
    case 'REVIEW_REQUIRED':
      return 'UNDER_REVIEW';
    case 'DATA_UNAVAILABLE':
      return 'HELD';
  }
}

export type ApprovalVerdict = { allowed: true } | { allowed: false; reason: string };

/** Who may record an approval. Agents never may; initiators never may approve their own transfer. */
export function evaluateApprovalAuthority(params: {
  approver: Actor;
  initiator: { kind: 'user' | 'agent'; id: string };
  state: TransactionState;
  existingApproverIds: readonly string[];
}): ApprovalVerdict {
  const { approver, initiator, state } = params;
  if (approver.kind !== 'user') return { allowed: false, reason: 'Only human users can approve transactions.' };
  if (!approver.permissions.has('transactions:approve')) return { allowed: false, reason: 'Approver lacks transactions:approve.' };
  if (state !== 'AWAITING_APPROVAL') return { allowed: false, reason: `Transaction is ${state}, not AWAITING_APPROVAL.` };
  if (initiator.kind === 'user' && initiator.id === approver.id) return { allowed: false, reason: 'Initiators cannot approve their own transactions (segregation of duties).' };
  if (params.existingApproverIds.includes(approver.id)) return { allowed: false, reason: 'This user has already approved.' };
  return { allowed: true };
}

/** Who may trigger execution of an APPROVED transaction. */
export function evaluateExecutionAuthority(params: { actor: Actor; state: TransactionState }): ApprovalVerdict {
  const { actor, state } = params;
  if (state !== 'APPROVED') return { allowed: false, reason: `Transaction is ${state}, not APPROVED.` };
  if (!actor.permissions.has('transactions:execute')) return { allowed: false, reason: 'Actor lacks transactions:execute.' };
  if (actor.kind === 'agent') {
    if (actor.suspended) return { allowed: false, reason: 'Agent is suspended.' };
    if ((actor.autonomyLevel ?? 0) < 3) return { allowed: false, reason: 'Agent autonomy level below 3 cannot trigger execution.' };
  }
  return { allowed: true };
}
