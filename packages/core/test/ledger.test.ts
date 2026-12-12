import { describe, expect, it } from 'vitest';
import {
  accountBalance,
  allTransitions,
  assertTransition,
  canonicalJson,
  canTransition,
  fingerprint,
  internalTransferLines,
  isTerminal,
  reversalLines,
  TRANSACTION_STATES,
  TRANSITIONS,
  validateJournalLines,
} from '../src/index.js';

describe('journal validation', () => {
  it('accepts a balanced entry', () => {
    expect(() =>
      validateJournalLines([
        { accountId: 'a', direction: 'DEBIT', amount: 100n, currency: 'USD' },
        { accountId: 'b', direction: 'CREDIT', amount: 100n, currency: 'USD' },
      ]),
    ).not.toThrow();
  });
  it('requires balance per currency, not in aggregate', () => {
    expect(() =>
      validateJournalLines([
        { accountId: 'a', direction: 'DEBIT', amount: 100n, currency: 'USD' },
        { accountId: 'b', direction: 'CREDIT', amount: 100n, currency: 'EUR' },
      ]),
    ).toThrow(/USD debits 100 != credits 0/);
  });
  it('rejects single-line, zero, negative and unknown-currency lines', () => {
    expect(() => validateJournalLines([{ accountId: 'a', direction: 'DEBIT', amount: 0n, currency: 'USD' }])).toThrow(/at least two/);
    expect(() =>
      validateJournalLines([
        { accountId: 'a', direction: 'DEBIT', amount: -5n, currency: 'USD' },
        { accountId: 'b', direction: 'CREDIT', amount: -5n, currency: 'USD' },
      ]),
    ).toThrow(/positive/);
    expect(() =>
      validateJournalLines([
        { accountId: 'a', direction: 'DEBIT', amount: 5n, currency: 'XXX' },
        { accountId: 'b', direction: 'CREDIT', amount: 5n, currency: 'XXX' },
      ]),
    ).toThrow(/unknown currency/);
  });
  it('reversal lines exactly cancel the original', () => {
    const lines = [
      { accountId: 'a', direction: 'DEBIT' as const, amount: 70n, currency: 'USD' },
      { accountId: 'b', direction: 'DEBIT' as const, amount: 30n, currency: 'USD' },
      { accountId: 'c', direction: 'CREDIT' as const, amount: 100n, currency: 'USD' },
    ];
    const rev = reversalLines(lines);
    validateJournalLines(rev);
    const net = new Map<string, bigint>();
    for (const l of [...lines, ...rev]) net.set(l.accountId, (net.get(l.accountId) ?? 0n) + (l.direction === 'DEBIT' ? l.amount : -l.amount));
    expect([...net.values()].every((v) => v === 0n)).toBe(true);
  });
  it('balances follow normal-balance conventions', () => {
    expect(accountBalance('ASSET', 100n, 30n)).toBe(70n);
    expect(accountBalance('LIABILITY', 30n, 100n)).toBe(70n);
    expect(accountBalance('REVENUE', 0n, 5n)).toBe(5n);
    expect(accountBalance('EXPENSE', 5n, 0n)).toBe(5n);
  });
  it('internal transfers decrease the source and increase the destination', () => {
    for (const type of ['ASSET', 'LIABILITY'] as const) {
      const lines = internalTransferLines({ type, sourceAccountId: 's', destinationAccountId: 'd', amount: 10n, currency: 'USD' });
      const bal = (id: string) => {
        const d = lines.filter((l) => l.accountId === id && l.direction === 'DEBIT').reduce((a, l) => a + l.amount, 0n);
        const c = lines.filter((l) => l.accountId === id && l.direction === 'CREDIT').reduce((a, l) => a + l.amount, 0n);
        return accountBalance(type, d, c);
      };
      expect(bal('s')).toBe(-10n);
      expect(bal('d')).toBe(10n);
    }
  });
});

describe('transaction state machine', () => {
  it('terminal states have no exits', () => {
    for (const s of ['BLOCKED', 'REJECTED', 'CANCELLED', 'SETTLED', 'FAILED'] as const) expect(isTerminal(s)).toBe(true);
  });
  it('execution can only start from APPROVED', () => {
    for (const s of TRANSACTION_STATES) expect(canTransition(s, 'EXECUTING')).toBe(s === 'APPROVED');
  });
  it('SETTLED is reachable only from EXECUTING or OUTCOME_UNKNOWN', () => {
    const into = TRANSACTION_STATES.filter((s) => canTransition(s, 'SETTLED'));
    expect(into.sort()).toEqual(['EXECUTING', 'OUTCOME_UNKNOWN']);
  });
  it('an unknown outcome cannot go back to executing (no automatic retry)', () => {
    expect(TRANSITIONS.OUTCOME_UNKNOWN).not.toContain('EXECUTING');
    expect(TRANSITIONS.OUTCOME_UNKNOWN).not.toContain('APPROVED');
    expect(() => assertTransition('OUTCOME_UNKNOWN', 'EXECUTING')).toThrow(/Illegal/);
  });
  it('approval cannot be skipped from review', () => {
    expect(canTransition('UNDER_REVIEW', 'APPROVED')).toBe(false);
    expect(canTransition('HELD', 'EXECUTING')).toBe(false);
  });
  it('allTransitions enumerates the table', () => {
    const n = Object.values(TRANSITIONS).reduce((a, t) => a + t.length, 0);
    expect(allTransitions()).toHaveLength(n);
  });
});

describe('canonical JSON', () => {
  it('is key-order independent and bigint-safe', () => {
    expect(canonicalJson({ b: 1n, a: [{ y: 2, x: 1 }] })).toBe('{"a":[{"x":1,"y":2}],"b":"1"}');
    expect(fingerprint({ a: 1, b: 2 })).toBe(fingerprint({ b: 2, a: 1 }));
    expect(fingerprint({ a: 1 })).not.toBe(fingerprint({ a: 2 }));
  });
});
