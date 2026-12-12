import { describe, expect, it } from 'vitest';
import {
  type Actor,
  AGENT_FORBIDDEN_PERMISSIONS,
  assessTransferRisk,
  effectiveAgentPermissions,
  evaluateApprovalAuthority,
  evaluateExecutionAuthority,
  evaluateTransferPolicy,
  PERMISSIONS,
  parseMoney,
  type RiskAssessment,
  ROLE_PERMISSIONS,
  stateForDecision,
  type TransferPolicyInput,
} from '../src/index.js';

const LOW: RiskAssessment = { rulesVersion: 't', score: 0, level: 'LOW', factors: [] };
const MED: RiskAssessment = { rulesVersion: 't', score: 40, level: 'MEDIUM', factors: [{ code: 'X', weight: 40, explanation: '' }] };
const HIGH: RiskAssessment = { rulesVersion: 't', score: 80, level: 'HIGH', factors: [{ code: 'Y', weight: 80, explanation: '' }] };

const treasurer: Actor = { kind: 'user', id: 'u1', permissions: ROLE_PERMISSIONS.treasurer };
const operator: Actor = { kind: 'user', id: 'u2', permissions: ROLE_PERMISSIONS.operator };
const agent = (level: 0 | 1 | 2 | 3 | 4, extra: Partial<Actor> = {}): Actor => ({
  kind: 'agent',
  id: 'agent-1',
  autonomyLevel: level,
  permissions: effectiveAgentPermissions(level, PERMISSIONS),
  ...extra,
});

function base(overrides: Partial<TransferPolicyInput> = {}): TransferPolicyInput {
  return {
    policy: {
      version: 'p1',
      limits: { USD: { perTransactionMax: 1_000_000n, dailyMax: 2_000_000n, userAutoApproveMax: 10_000n, agentAutomationMax: 5_000n, dualApprovalMin: 500_000n } },
    },
    actor: treasurer,
    intent: { sourceAccountId: 'a', destinationAccountId: 'b', amount: parseMoney('50.00', 'USD') },
    controls: { globalFreeze: false, orgFreeze: false, readOnly: false, providerFrozen: false },
    source: { id: 'a', currency: 'USD', type: 'LIABILITY', status: 'active' },
    destination: { id: 'b', currency: 'USD', type: 'LIABILITY', status: 'active' },
    sourceAvailable: 1_000_000n,
    usedToday: 0n,
    risk: LOW,
    compliance: 'NOT_REQUIRED',
    existingApprovals: 0,
    ...overrides,
  };
}

const decide = (o: Partial<TransferPolicyInput> = {}) => evaluateTransferPolicy(base(o));

describe('transfer policy: happy paths', () => {
  it('auto-approves a small LOW-risk transfer by a user with execute permission', () => {
    const r = decide();
    expect(r.decision).toBe('APPROVED_BY_POLICY');
    expect(r.requiredApprovals).toBe(0);
    expect(r.checks.every((c) => c.passed)).toBe(true);
  });
  it('requires approval above the user self-authorisation limit', () => {
    const r = decide({ intent: { ...base().intent, amount: parseMoney('100.01', 'USD') } });
    expect(r.decision).toBe('REQUIRES_HUMAN_APPROVAL');
    expect(r.requiredApprovals).toBe(1);
  });
  it('requires two approvals at the dual-approval threshold', () => {
    const r = decide({ intent: { ...base().intent, amount: parseMoney('5000.00', 'USD') } });
    expect(r.requiredApprovals).toBe(2);
  });
  it('users without execute permission always need approval', () => {
    expect(decide({ actor: operator }).decision).toBe('REQUIRES_HUMAN_APPROVAL');
  });
  it('recorded approvals satisfy the requirement at execution time', () => {
    const amount = parseMoney('5000.00', 'USD');
    expect(decide({ intent: { ...base().intent, amount }, existingApprovals: 1 }).decision).toBe('REQUIRES_HUMAN_APPROVAL');
    expect(decide({ intent: { ...base().intent, amount }, existingApprovals: 2 }).decision).toBe('APPROVED_BY_POLICY');
  });
});

describe('transfer policy: fail closed', () => {
  const unavailable: Array<[string, Partial<TransferPolicyInput>]> = [
    ['controls', { controls: undefined }],
    ['source', { source: undefined }],
    ['destination', { destination: undefined }],
    ['balance', { sourceAvailable: undefined }],
    ['daily usage', { usedToday: undefined }],
    ['risk', { risk: undefined }],
    ['compliance missing', { compliance: undefined }],
    ['compliance provider down', { compliance: 'UNAVAILABLE' }],
  ];
  it.each(unavailable)('missing %s => DATA_UNAVAILABLE, never approved', (_n, o) => {
    const r = decide(o);
    expect(r.decision).toBe('DATA_UNAVAILABLE');
    expect(stateForDecision(r.decision)).toBe('HELD');
  });
  it('blocks under any freeze or read-only mode, regardless of actor', () => {
    for (const k of ['globalFreeze', 'orgFreeze', 'readOnly', 'providerFrozen'] as const) {
      const controls = { globalFreeze: false, orgFreeze: false, readOnly: false, providerFrozen: false, [k]: true };
      expect(decide({ controls }).decision, k).toBe('BLOCKED_BY_POLICY');
      expect(decide({ controls, actor: agent(4), automation: { recipientAllowlisted: true, withinTimeWindow: true } }).decision).toBe('BLOCKED_BY_POLICY');
    }
  });
  it('a freeze outranks every other outcome, including missing data', () => {
    const r = decide({ controls: { globalFreeze: true, orgFreeze: false, readOnly: false, providerFrozen: false }, sourceAvailable: undefined, risk: undefined });
    expect(r.decision).toBe('BLOCKED_BY_POLICY');
  });
  it('denies by default when no limits exist for the currency', () => {
    const r = decide({
      intent: { ...base().intent, amount: parseMoney('1.00', 'EUR') },
      source: { ...base().source!, currency: 'EUR' },
      destination: { ...base().destination!, currency: 'EUR' },
    });
    expect(r.decision).toBe('BLOCKED_BY_POLICY');
    expect(r.checks.find((c) => c.id === 'limits.configured')?.passed).toBe(false);
  });
});

describe('transfer policy: validation', () => {
  it('rejects insufficient funds', () => expect(decide({ sourceAvailable: 4999n }).decision).toBe('REJECTED'));
  it('rejects non-positive amounts', () => expect(decide({ intent: { ...base().intent, amount: parseMoney('0', 'USD') } }).decision).toBe('REJECTED'));
  it('rejects same-account transfers', () => expect(decide({ intent: { ...base().intent, destinationAccountId: 'a' } }).decision).toBe('REJECTED'));
  it('rejects unknown accounts (cross-tenant lookups appear as null)', () => expect(decide({ destination: null }).decision).toBe('REJECTED'));
  it('rejects inactive accounts', () => expect(decide({ source: { ...base().source!, status: 'frozen' } }).decision).toBe('REJECTED'));
  it('rejects currency mismatch', () => expect(decide({ destination: { ...base().destination!, currency: 'EUR' } }).decision).toBe('REJECTED'));
  it('rejects mixed account types', () => expect(decide({ destination: { ...base().destination!, type: 'ASSET' } }).decision).toBe('REJECTED'));
  it('blocks over per-transaction and daily limits', () => {
    expect(decide({ intent: { ...base().intent, amount: parseMoney('10000.01', 'USD') } }).decision).toBe('BLOCKED_BY_POLICY');
    expect(decide({ usedToday: 1_999_000n, intent: { ...base().intent, amount: parseMoney('10.01', 'USD') } }).decision).toBe('BLOCKED_BY_POLICY');
  });
  it('compliance hit blocks; possible match routes to review', () => {
    expect(decide({ compliance: 'HIT' }).decision).toBe('BLOCKED_BY_POLICY');
    expect(decide({ compliance: 'POSSIBLE_MATCH' }).decision).toBe('REVIEW_REQUIRED');
  });
  it('risk escalates: MEDIUM needs approval, HIGH needs review', () => {
    expect(decide({ risk: MED }).decision).toBe('REQUIRES_HUMAN_APPROVAL');
    expect(decide({ risk: HIGH }).decision).toBe('REVIEW_REQUIRED');
  });
  it('lists every failing check, not just the first (explainability)', () => {
    const r = decide({ sourceAvailable: 0n, compliance: 'POSSIBLE_MATCH', risk: MED });
    expect(r.decision).toBe('REJECTED');
    const failed = r.checks.filter((c) => !c.passed).map((c) => c.id);
    expect(failed).toEqual(expect.arrayContaining(['funds.available', 'compliance']));
  });
});

describe('transfer policy: AI agents', () => {
  it('levels 0 and 1 cannot propose', () => {
    expect(decide({ actor: agent(0) }).decision).toBe('BLOCKED_BY_POLICY');
    expect(decide({ actor: agent(1) }).decision).toBe('BLOCKED_BY_POLICY');
  });
  it('levels 2 and 3 always require human approval, even for tiny amounts', () => {
    for (const lvl of [2, 3] as const) {
      const r = decide({ actor: agent(lvl), intent: { ...base().intent, amount: parseMoney('0.01', 'USD') } });
      expect(r.decision).toBe('REQUIRES_HUMAN_APPROVAL');
    }
  });
  it('level 4 executes only when every guardrail holds', () => {
    const ok = { actor: agent(4), automation: { recipientAllowlisted: true, withinTimeWindow: true } };
    expect(decide(ok).decision).toBe('APPROVED_BY_POLICY');
    expect(decide({ ...ok, automation: undefined }).decision).toBe('REQUIRES_HUMAN_APPROVAL');
    expect(decide({ ...ok, automation: { recipientAllowlisted: false, withinTimeWindow: true } }).decision).toBe('REQUIRES_HUMAN_APPROVAL');
    expect(decide({ ...ok, automation: { recipientAllowlisted: true, withinTimeWindow: false } }).decision).toBe('REQUIRES_HUMAN_APPROVAL');
    expect(decide({ ...ok, intent: { ...base().intent, amount: parseMoney('50.01', 'USD') } }).decision).toBe('REQUIRES_HUMAN_APPROVAL');
    expect(decide({ ...ok, risk: MED }).decision).toBe('REQUIRES_HUMAN_APPROVAL');
  });
  it('suspended agents are blocked', () => {
    expect(decide({ actor: agent(4, { suspended: true }), automation: { recipientAllowlisted: true, withinTimeWindow: true } }).decision).toBe('BLOCKED_BY_POLICY');
  });
  it('an agent cannot gain forbidden permissions even if an admin grants everything', () => {
    for (const lvl of [0, 1, 2, 3, 4] as const) {
      const eff = effectiveAgentPermissions(lvl, PERMISSIONS);
      for (const p of AGENT_FORBIDDEN_PERMISSIONS) expect(eff.has(p)).toBe(false);
    }
    expect(effectiveAgentPermissions(1, PERMISSIONS).has('transactions:propose')).toBe(false);
    expect(effectiveAgentPermissions(2, PERMISSIONS).has('transactions:execute')).toBe(false);
  });
  it('an agent claiming a forged permission set is still bounded by autonomy level in policy', () => {
    const forged: Actor = { kind: 'agent', id: 'x', autonomyLevel: 2, permissions: new Set(PERMISSIONS) };
    // Level 2 never self-authorises, regardless of permissions it claims.
    expect(decide({ actor: forged, intent: { ...base().intent, amount: parseMoney('0.01', 'USD') } }).decision).toBe('REQUIRES_HUMAN_APPROVAL');
  });
});

describe('approval and execution authority', () => {
  const approver: Actor = { kind: 'user', id: 'u9', permissions: ROLE_PERMISSIONS.approver };
  const args = { approver, initiator: { kind: 'user' as const, id: 'u1' }, state: 'AWAITING_APPROVAL' as const, existingApproverIds: [] };
  it('allows a distinct authorised human', () => expect(evaluateApprovalAuthority(args).allowed).toBe(true));
  it('forbids self-approval', () => expect(evaluateApprovalAuthority({ ...args, initiator: { kind: 'user', id: 'u9' } }).allowed).toBe(false));
  it('forbids double approval by the same person', () => expect(evaluateApprovalAuthority({ ...args, existingApproverIds: ['u9'] }).allowed).toBe(false));
  it('forbids agents from approving, even with forged permissions', () => {
    expect(evaluateApprovalAuthority({ ...args, approver: { kind: 'agent', id: 'a', autonomyLevel: 4, permissions: new Set(PERMISSIONS) } }).allowed).toBe(false);
  });
  it('forbids users without approve permission', () =>
    expect(evaluateApprovalAuthority({ ...args, approver: { ...approver, permissions: ROLE_PERMISSIONS.viewer } }).allowed).toBe(false));
  it('forbids approval outside AWAITING_APPROVAL', () => expect(evaluateApprovalAuthority({ ...args, state: 'APPROVED' }).allowed).toBe(false));
  it('execution requires APPROVED state and permission; agents need level >= 3', () => {
    expect(evaluateExecutionAuthority({ actor: treasurer, state: 'APPROVED' }).allowed).toBe(true);
    expect(evaluateExecutionAuthority({ actor: treasurer, state: 'AWAITING_APPROVAL' }).allowed).toBe(false);
    expect(evaluateExecutionAuthority({ actor: operator, state: 'APPROVED' }).allowed).toBe(false);
    expect(evaluateExecutionAuthority({ actor: agent(2), state: 'APPROVED' }).allowed).toBe(false);
    expect(evaluateExecutionAuthority({ actor: agent(3), state: 'APPROVED' }).allowed).toBe(true);
  });
});

describe('risk rules', () => {
  const now = new Date('2026-12-11T12:00:00Z');
  const old = new Date('2026-01-01T00:00:00Z');
  it('LOW for an established recipient and normal amount', () => {
    const r = assessTransferRisk({
      now,
      amount: 1000n,
      history: { sampleSize: 20, medianAmount: 900n },
      destination: { createdAt: old, detailsChangedAt: null, previousTransfersFromSource: 5 },
      velocity: { countLastHour: 1, countLast24h: 3 },
    });
    expect(r.level).toBe('LOW');
    expect(r.factors).toEqual([]);
  });
  it('HIGH for a recently changed recipient receiving an unusual amount', () => {
    const r = assessTransferRisk({
      now,
      amount: 100_000n,
      history: { sampleSize: 20, medianAmount: 900n },
      destination: { createdAt: old, detailsChangedAt: new Date('2026-12-11T06:00:00Z'), previousTransfersFromSource: 0 },
      velocity: { countLastHour: 0, countLast24h: 0 },
    });
    expect(r.level).toBe('HIGH');
    expect(r.factors.map((f) => f.code)).toEqual(['FIRST_TRANSFER_TO_RECIPIENT', 'RECIPIENT_DETAILS_CHANGED', 'UNUSUAL_AMOUNT']);
  });
  it('flags velocity', () => {
    const r = assessTransferRisk({
      now,
      amount: 1n,
      history: { sampleSize: 20, medianAmount: 1n },
      destination: { createdAt: old, detailsChangedAt: null, previousTransfersFromSource: 3 },
      velocity: { countLastHour: 12, countLast24h: 12 },
    });
    expect(r.factors.map((f) => f.code)).toContain('HIGH_VELOCITY_1H');
  });
});
