import { getCurrency } from './currency.js';
import { UnbalancedEntryError } from './errors.js';

export type AccountType = 'ASSET' | 'LIABILITY' | 'EQUITY' | 'REVENUE' | 'EXPENSE';
export type Direction = 'DEBIT' | 'CREDIT';

export const ACCOUNT_TYPES: readonly AccountType[] = ['ASSET', 'LIABILITY', 'EQUITY', 'REVENUE', 'EXPENSE'];

export const NORMAL_BALANCE: Readonly<Record<AccountType, Direction>> = {
  ASSET: 'DEBIT',
  EXPENSE: 'DEBIT',
  LIABILITY: 'CREDIT',
  EQUITY: 'CREDIT',
  REVENUE: 'CREDIT',
};

export interface JournalLineInput {
  readonly accountId: string;
  readonly direction: Direction;
  /** Strictly positive minor units. Direction carries the sign. */
  readonly amount: bigint;
  readonly currency: string;
}

/**
 * Validate a proposed journal entry. The database enforces the same
 * invariants independently (deferred constraint trigger); this check exists so
 * callers get a precise error before touching the database.
 */
export function validateJournalLines(lines: readonly JournalLineInput[]): void {
  const problems: string[] = [];
  if (lines.length < 2) problems.push('an entry needs at least two lines');
  const totals = new Map<string, { debit: bigint; credit: bigint }>();
  lines.forEach((l, i) => {
    try {
      getCurrency(l.currency);
    } catch {
      problems.push(`line ${i}: unknown currency ${l.currency}`);
    }
    if (l.amount <= 0n) problems.push(`line ${i}: amount must be positive`);
    if (l.direction !== 'DEBIT' && l.direction !== 'CREDIT') problems.push(`line ${i}: invalid direction`);
    const t = totals.get(l.currency) ?? { debit: 0n, credit: 0n };
    if (l.direction === 'DEBIT') t.debit += l.amount;
    else t.credit += l.amount;
    totals.set(l.currency, t);
  });
  for (const [cur, t] of totals) {
    if (t.debit !== t.credit) problems.push(`${cur} debits ${t.debit} != credits ${t.credit}`);
  }
  if (problems.length) throw new UnbalancedEntryError(problems);
}

/** Signed balance in the account's normal direction (positive = normal). */
export function accountBalance(type: AccountType, debits: bigint, credits: bigint): bigint {
  return NORMAL_BALANCE[type] === 'DEBIT' ? debits - credits : credits - debits;
}

/** Lines that exactly reverse an entry. Reversal is the only correction mechanism. */
export function reversalLines(lines: readonly JournalLineInput[]): JournalLineInput[] {
  return lines.map((l) => ({ ...l, direction: l.direction === 'DEBIT' ? 'CREDIT' : 'DEBIT' }));
}

/**
 * Lines for moving value between two ledger accounts of the same type and
 * currency: decrease the source, increase the destination, in each account's
 * normal-balance sense. Mixed-type transfers are rejected: they would not be a
 * transfer but a reclassification and need an explicit accounting entry.
 */
export function internalTransferLines(params: { type: AccountType; sourceAccountId: string; destinationAccountId: string; amount: bigint; currency: string }): JournalLineInput[] {
  const normal = NORMAL_BALANCE[params.type];
  const opposite: Direction = normal === 'DEBIT' ? 'CREDIT' : 'DEBIT';
  const lines: JournalLineInput[] = [
    { accountId: params.sourceAccountId, direction: opposite, amount: params.amount, currency: params.currency },
    { accountId: params.destinationAccountId, direction: normal, amount: params.amount, currency: params.currency },
  ];
  validateJournalLines(lines);
  return lines;
}

/**
 * Lines for money leaving the organisation: credit the ASSET it leaves, debit
 * the LIABILITY it settles or the EXPENSE it is for. A network fee leaves the
 * same ASSET and is recorded against its own EXPENSE account.
 */
export function externalPaymentLines(params: {
  sourceAccountId: string;
  destinationAccountId: string;
  amount: bigint;
  currency: string;
  fee?: { accountId: string; amount: bigint };
}): JournalLineInput[] {
  const { currency, fee } = params;
  const lines: JournalLineInput[] = [
    { accountId: params.destinationAccountId, direction: 'DEBIT', amount: params.amount, currency },
    ...(fee ? [{ accountId: fee.accountId, direction: 'DEBIT' as const, amount: fee.amount, currency }] : []),
    { accountId: params.sourceAccountId, direction: 'CREDIT', amount: params.amount + (fee?.amount ?? 0n), currency },
  ];
  validateJournalLines(lines);
  return lines;
}
