import { IllegalTransitionError } from './errors.js';

/**
 * Transaction lifecycle. Note the explicit distinction between FAILED (the
 * provider confirmed nothing happened) and OUTCOME_UNKNOWN (we do not know —
 * e.g. a timeout). OUTCOME_UNKNOWN can only be resolved by reconciliation and
 * is never retried automatically.
 */
export const TRANSACTION_STATES = [
  'PROPOSED', // created, policy not yet evaluated
  'HELD', // policy could not evaluate: required data unavailable
  'UNDER_REVIEW', // fraud/compliance human review required
  'AWAITING_APPROVAL', // waiting for authorised human approval(s)
  'APPROVED', // authorised; may be executed
  'BLOCKED', // blocked by policy (terminal)
  'REJECTED', // rejected by policy validation or a human (terminal)
  'CANCELLED', // withdrawn before execution (terminal)
  'EXECUTING', // execution submitted to an adapter; outcome pending
  'OUTCOME_UNKNOWN', // execution outcome could not be determined; needs reconciliation
  'SETTLED', // execution confirmed (terminal)
  'FAILED', // execution confirmed not to have happened (terminal)
] as const;

export type TransactionState = (typeof TRANSACTION_STATES)[number];

const EVALUATION_OUTCOMES: TransactionState[] = [
  'HELD',
  'UNDER_REVIEW',
  'AWAITING_APPROVAL',
  'APPROVED',
  'BLOCKED',
  'REJECTED',
  'CANCELLED',
];

export const TRANSITIONS: Readonly<Record<TransactionState, readonly TransactionState[]>> = {
  PROPOSED: EVALUATION_OUTCOMES,
  HELD: EVALUATION_OUTCOMES.filter((s) => s !== 'HELD'),
  UNDER_REVIEW: ['AWAITING_APPROVAL', 'REJECTED', 'CANCELLED'],
  AWAITING_APPROVAL: ['APPROVED', 'REJECTED', 'CANCELLED'],
  APPROVED: ['EXECUTING', 'CANCELLED'],
  EXECUTING: ['SETTLED', 'FAILED', 'OUTCOME_UNKNOWN'],
  OUTCOME_UNKNOWN: ['SETTLED', 'FAILED'],
  BLOCKED: [],
  REJECTED: [],
  CANCELLED: [],
  SETTLED: [],
  FAILED: [],
};

export function canTransition(from: TransactionState, to: TransactionState): boolean {
  return TRANSITIONS[from].includes(to);
}

export function assertTransition(from: TransactionState, to: TransactionState): void {
  if (!canTransition(from, to)) throw new IllegalTransitionError(from, to);
}

export function isTerminal(s: TransactionState): boolean {
  return TRANSITIONS[s].length === 0;
}

/** Every (from, to) pair; the database migration seeds the same table. */
export function allTransitions(): Array<[TransactionState, TransactionState]> {
  return TRANSACTION_STATES.flatMap((from) => TRANSITIONS[from].map((to) => [from, to] as [TransactionState, TransactionState]));
}
