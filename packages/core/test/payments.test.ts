import { describe, expect, it } from 'vitest';
import {
  AGENT_FORBIDDEN_PERMISSIONS,
  evaluateTransferPolicy,
  externalPaymentLines,
  getCurrency,
  type InvoicedLine,
  matchInvoice,
  type OrderedLine,
  parseMoney,
  ROLE_PERMISSIONS,
  type TransferPolicyInput,
} from '../src/index.js';

const limits = { perTransactionMax: 1_000_000n, dailyMax: 2_000_000n, userAutoApproveMax: 10_000n, agentAutomationMax: 0n, dualApprovalMin: 500_000n };
const input = (over: Partial<TransferPolicyInput> = {}): TransferPolicyInput => ({
  policy: { version: 't', limits: { ZAR: limits } },
  actor: { kind: 'user', id: 'u', permissions: ROLE_PERMISSIONS.treasurer },
  intent: { sourceAccountId: 'bank', destinationAccountId: 'payables', amount: parseMoney('50.00', 'ZAR'), kind: 'external_payment' },
  controls: { globalFreeze: false, orgFreeze: false, readOnly: false, providerFrozen: false },
  source: { id: 'bank', currency: 'ZAR', type: 'ASSET', status: 'active' },
  destination: { id: 'payables', currency: 'ZAR', type: 'LIABILITY', status: 'active' },
  sourceAvailable: 100_000n,
  usedToday: 0n,
  risk: { rulesVersion: 'r', score: 0, level: 'LOW', factors: [] },
  compliance: 'NOT_REQUIRED',
  existingApprovals: 0,
  ...over,
});
const high = { rulesVersion: 'r', score: 90, level: 'HIGH', factors: [] } as const;

describe('external payments in the policy engine', () => {
  it('may settle a liability or pay an expense, and nothing else', () => {
    const to = (type: 'ASSET' | 'LIABILITY' | 'EQUITY' | 'REVENUE' | 'EXPENSE') =>
      evaluateTransferPolicy(input({ destination: { id: 'x', currency: 'ZAR', type, status: 'active' } })).decision;
    expect([to('LIABILITY'), to('EXPENSE')]).toEqual(['APPROVED_BY_POLICY', 'APPROVED_BY_POLICY']);
    expect([to('ASSET'), to('EQUITY'), to('REVENUE')]).toEqual(['REJECTED', 'REJECTED', 'REJECTED']);
    expect(evaluateTransferPolicy(input({ source: { id: 'bank', currency: 'ZAR', type: 'LIABILITY', status: 'active' } })).decision).toBe('REJECTED');
  });
  it('does not loosen internal transfers', () => {
    expect(evaluateTransferPolicy(input({ intent: { sourceAccountId: 'bank', destinationAccountId: 'payables', amount: parseMoney('50.00', 'ZAR') } })).decision).toBe('REJECTED');
  });
  it('posts a balanced entry', () => {
    expect(externalPaymentLines({ sourceAccountId: 'bank', destinationAccountId: 'ap', amount: 5n, currency: 'ZAR' }).map((l) => `${l.direction} ${l.accountId}`)).toEqual([
      'DEBIT ap',
      'CREDIT bank',
    ]);
  });
  it('records a network fee on its own line, out of the same account', () => {
    const lines = externalPaymentLines({ sourceAccountId: 'wallet', destinationAccountId: 'ap', amount: 1_000n, currency: 'TBTC', fee: { accountId: 'fees', amount: 141n } });
    expect(lines.map((l) => `${l.direction} ${l.accountId} ${l.amount}`)).toEqual(['DEBIT ap 1000', 'DEBIT fees 141', 'CREDIT wallet 1141']);
  });
});

describe('the most a payment may cost in network fees', () => {
  const pay = (amount: string, feeLimit: bigint, over: Partial<TransferPolicyInput> = {}) =>
    evaluateTransferPolicy(
      input({ intent: { sourceAccountId: 'bank', destinationAccountId: 'payables', amount: parseMoney(amount, 'ZAR'), kind: 'external_payment', feeLimit }, ...over }),
    );
  it('counts towards every limit', () => {
    expect([pay('100.00', 0n).decision, pay('100.00', 1n).decision]).toEqual(['APPROVED_BY_POLICY', 'REQUIRES_HUMAN_APPROVAL']);
    expect([pay('4999.99', 0n).requiredApprovals, pay('4999.99', 1n).requiredApprovals]).toEqual([1, 2]);
    const rich = { sourceAvailable: 10_000_000n };
    expect([pay('10000.00', 0n, rich).decision, pay('10000.00', 1n, rich).decision]).toEqual(['REQUIRES_HUMAN_APPROVAL', 'BLOCKED_BY_POLICY']);
    const used = { usedToday: 1_995_000n };
    expect([pay('50.00', 0n, used).decision, pay('50.00', 1n, used).decision]).toEqual(['APPROVED_BY_POLICY', 'BLOCKED_BY_POLICY']);
  });
  it('must be covered by the balance', () => {
    expect([pay('50.00', 0n, { sourceAvailable: 5_000n }).decision, pay('50.00', 1n, { sourceAvailable: 5_000n }).decision]).toEqual(['APPROVED_BY_POLICY', 'REJECTED']);
  });
  it('cannot be negative', () => expect(pay('50.00', -1n).decision).toBe('REJECTED'));
});

it('test coins are a currency of their own and never mix with bitcoin', () => {
  expect(getCurrency('TBTC')).toMatchObject({ kind: 'test', exponent: 8 });
  expect(() => externalPaymentLines({ sourceAccountId: 'w', destinationAccountId: 'd', amount: 0n, currency: 'TBTC' })).toThrow();
  const paid = evaluateTransferPolicy(
    input({
      policy: { version: 't', limits: { BTC: limits, TBTC: limits } },
      intent: { sourceAccountId: 'bank', destinationAccountId: 'payables', amount: parseMoney('0.00001', 'BTC'), kind: 'external_payment' },
      source: { id: 'bank', currency: 'TBTC', type: 'ASSET', status: 'active' },
    }),
  );
  expect(paid.decision).toBe('REJECTED');
});

describe('a cleared review', () => {
  it('moves high risk on to approval, never straight to approved', () => {
    expect(evaluateTransferPolicy(input({ risk: high })).decision).toBe('REVIEW_REQUIRED');
    const cleared = evaluateTransferPolicy(input({ risk: high, reviewCleared: true }));
    expect([cleared.decision, cleared.requiredApprovals]).toEqual(['REQUIRES_HUMAN_APPROVAL', 1]);
    expect(evaluateTransferPolicy(input({ risk: high, reviewCleared: true, existingApprovals: 1 })).decision).toBe('APPROVED_BY_POLICY');
  });
  it('cannot override a freeze, a confirmed hit, a limit or missing data', () => {
    const c = { reviewCleared: true, existingApprovals: 5 };
    expect(evaluateTransferPolicy(input({ ...c, controls: { globalFreeze: true, orgFreeze: false, readOnly: false, providerFrozen: false } })).decision).toBe('BLOCKED_BY_POLICY');
    expect(evaluateTransferPolicy(input({ ...c, compliance: 'HIT' })).decision).toBe('BLOCKED_BY_POLICY');
    expect(evaluateTransferPolicy(input({ ...c, usedToday: 2_000_000n })).decision).toBe('BLOCKED_BY_POLICY');
    expect(evaluateTransferPolicy(input({ ...c, compliance: 'UNAVAILABLE' })).decision).toBe('DATA_UNAVAILABLE');
    expect(evaluateTransferPolicy(input({ ...c, risk: undefined })).decision).toBe('DATA_UNAVAILABLE');
  });
});

it('agents can never manage recipients, limits, wallets, alerts or purchasing', () => {
  for (const p of ['beneficiaries:manage', 'policies:manage', 'wallets:manage', 'alerts:manage', 'supply:manage', 'supply:approve'] as const)
    expect(AGENT_FORBIDDEN_PERMISSIONS.has(p)).toBe(true);
});

describe('three-way invoice matching', () => {
  const order: OrderedLine[] = [
    { id: 'a', ordered: 10n, received: 6n, invoicedElsewhere: 0n, unitPrice: 2_500n },
    { id: 'b', ordered: 5n, received: 5n, invoicedElsewhere: 3n, unitPrice: 100n },
  ];
  const codes = (lines: InvoicedLine[], total?: bigint, currency = 'ZAR') =>
    matchInvoice({
      orderCurrency: 'ZAR',
      invoiceCurrency: currency,
      orderLines: order,
      invoiceLines: lines,
      statedTotal: total ?? lines.reduce((s, l) => s + l.quantity * l.unitPrice, 0n),
    }).map((d) => d.code);
  const line = (orderLineId: string, quantity: bigint, unitPrice: bigint) => ({ orderLineId, quantity, unitPrice });

  it('accepts what was received, at or below the agreed price', () => {
    expect(codes([line('a', 6n, 2_500n), line('b', 2n, 90n)])).toEqual([]);
  });
  it.each<[string, InvoicedLine[], string]>([
    ['more than was received', [line('a', 7n, 2_500n)], 'MORE_THAN_RECEIVED'],
    ['goods already invoiced', [line('b', 3n, 100n)], 'MORE_THAN_RECEIVED'],
    ['a higher price', [line('a', 1n, 2_501n)], 'PRICE_ABOVE_ORDER'],
    ['something never ordered', [line('z', 1n, 1n)], 'UNKNOWN_LINE'],
    ['a zero quantity', [line('a', 0n, 1n)], 'INVALID_QUANTITY'],
    ['nothing at all', [], 'NO_LINES'],
  ])('flags %s', (_n, lines, code) => expect(codes(lines)).toEqual([code]));
  it('flags a repeated line, a wrong total and a wrong currency', () => {
    expect(codes([line('a', 1n, 1n), line('a', 1n, 1n)])).toContain('DUPLICATE_LINE');
    expect(codes([line('a', 1n, 2_500n)], 2_400n)).toEqual(['TOTAL_MISMATCH']);
    expect(codes([line('a', 1n, 2_500n)], undefined, 'USD')).toEqual(['CURRENCY_MISMATCH']);
  });
});
