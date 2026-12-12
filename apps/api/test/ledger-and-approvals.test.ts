import { randomUUID } from 'node:crypto';
import { allTransitions } from '@solven/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Business, ok } from './support/business.js';
import { World } from './support/harness.js';

let w: World;
let b: Business;
beforeAll(async () => {
  w = await World.start();
  b = await Business.open(w);
});
afterAll(() => w.stop());

/** Speak to the database exactly as the API's restricted role does. */
const asApp = (sql: string, params: unknown[] = []) => w.db.transaction({ userId: b.treasurer.id, orgId: b.org }, (tx) => tx.query(sql, params));

describe('ledger', () => {
  it('refuses entries that do not balance, overdraw, or use impossible amounts', async () => {
    expect((await b.post(b.bank, b.capital, '10.00', '9.99')).code).toBe('UNBALANCED_ENTRY');
    expect((await b.post(b.payables, b.bank, '10000.01')).code).toBe('INSUFFICIENT_FUNDS');
    expect((await b.post(b.bank, b.capital, '0.001')).code).toBe('PRECISION_EXCEEDED');
    expect((await b.post(b.bank, b.capital, '0.00')).status).toBe(422);
    expect((await b.post(b.bank, b.capital, '-5.00')).code).toBe('VALIDATION_FAILED');
    expect(await b.balances()).toMatchObject({ BANK: { ledger: '10000.00' }, CAPITAL: { ledger: '10000.00' } });
  });

  it('keeps enormous amounts exact, and corrects only by reversal', async () => {
    const { id } = ok(await b.post(b.savings, b.capital, '123456789012345678901234567.89'));
    expect((await b.balances()).SAVINGS?.ledger).toBe('123456789012345678901239567.89');
    const reverse = () => b.owner.post(`${b.url}/journal/${id}/reverse`, { reason: 'Only a test' });
    ok(await reverse());
    expect((await b.balances()).SAVINGS?.ledger).toBe('5000.00');
    expect((await reverse()).code).toBe('ALREADY_REVERSED');
  });

  it('the database itself refuses edits, late lines, empty entries and direct balance changes', async () => {
    const id = (await asApp('select id from journal_entries limit 1')).rows[0].id;
    for (const sql of [
      `update journal_entries set description = 'x'`,
      'delete from journal_lines',
      'update account_balances set debits = 0',
      'update transactions set amount = 1',
    ]) {
      await expect(asApp(sql), sql).rejects.toThrow(/permission denied/);
    }
    for (const sql of ['update journal_lines set amount = 1', 'delete from journal_entries', 'truncate journal_lines cascade'])
      await expect(w.admin.query(sql), sql).rejects.toThrow(/append-only/);
    const late = `insert into journal_lines (org_id, entry_id, account_id, direction, amount, currency) values ($1, $2, $3, 'DEBIT', 1, 'ZAR')`;
    await expect(asApp(late, [b.org, id, b.bank])).rejects.toThrow(/cannot be added to/);
    const empty = `insert into journal_entries (org_id, kind, description, posted_by) values ($1, 'manual', 'empty', $2)`;
    await expect(asApp(empty, [b.org, b.owner.id])).rejects.toThrow(/at least two lines/);
  });

  it('the database refuses an unbalanced entry and an overdraft even when the application is bypassed', async () => {
    const force = (debit: number, credit: number) =>
      w.db.transaction({ userId: b.owner.id, orgId: b.org }, async (tx) => {
        const id = randomUUID();
        await tx.query(`insert into journal_entries (id, org_id, kind, description, posted_by) values ($1, $2, 'manual', 'forced', $3)`, [id, b.org, b.owner.id]);
        const line = `insert into journal_lines (org_id, entry_id, account_id, direction, amount, currency) values ($1, $2, $3, $4, $5, 'ZAR')`;
        await tx.query(line, [b.org, id, b.payables, 'DEBIT', debit]);
        await tx.query(line, [b.org, id, b.bank, 'CREDIT', credit]);
      });
    const before = await b.balances();
    await expect(force(500, 499)).rejects.toThrow(/debits and credits differ/);
    await expect(force(999_999_999, 999_999_999)).rejects.toThrow(/overdrawn/);
    expect(await b.balances()).toEqual(before);
  });

  it('closes an account only when it is empty', async () => {
    expect((await b.owner.post(`${b.url}/accounts/${b.bank}/close`)).code).toBe('ACCOUNT_IN_USE');
  });
});

describe('proposing', () => {
  it('moves nothing, and is blocked entirely when no limits are set', async () => {
    const bare = await Business.open(w, { limits: false });
    const { id, state } = ok(await bare.propose());
    expect(state).toBe('BLOCKED');
    expect((await bare.detail(id)).evaluation.checks.find((c: any) => c.id === 'limits.configured').passed).toBe(false);
    expect((await bare.balances()).BANK?.ledger).toBe('10000.00');
  });

  it('the same request five times at once makes one transaction', async () => {
    const key = randomUUID();
    const results = await Promise.all([1, 2, 3, 4, 5].map(() => b.propose({ amount: '11.00' }, key)));
    expect(new Set(results.map((r) => ok(r).id)).size).toBe(1);
    expect((await b.propose({ amount: '12.00' }, key)).code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect((await b.propose({}, 'short')).code).toBe('IDEMPOTENCY_KEY_REQUIRED');
  });

  it('refuses another organisation’s accounts and recipients', async () => {
    const other = await Business.open(w);
    expect((await b.propose({ destinationAccountId: other.savings })).status).toBe(404);
    expect((await b.payment(await other.recipient())).status).toBe(404);
  });
});

describe('approving', () => {
  it('never allows the person who started it, not even an owner, nor anyone twice', async () => {
    const { id } = ok(await b.propose({ amount: '3500.00' }, randomUUID(), b.owner));
    expect((await b.act(id, 'approve', b.owner, {})).code).toBe('APPROVAL_REFUSED');
    expect((await b.act(id, 'approve', b.treasurer, {})).code).toBe('PERMISSION_DENIED');
    expect(ok(await b.act(id, 'approve', b.approver, {})).state).toBe('AWAITING_APPROVAL');
    expect((await b.act(id, 'approve', b.approver, {})).code).toBe('APPROVAL_REFUSED');
    expect((await b.act(id, 'execute', b.owner)).code).toBe('EXECUTION_REFUSED');
    expect(ok(await b.act(id, 'approve', b.second, {})).state).toBe('APPROVED');
    ok(await b.act(id, 'cancel', b.owner, { reason: 'Only a test' }));
  });

  it('the database refuses self-approval, skipped approvals and invented history', async () => {
    const { id } = ok(await b.propose());
    const self = 'insert into transaction_approvals (org_id, transaction_id, user_id) values ($1, $2, $3)';
    await expect(asApp(self, [b.org, id, b.treasurer.id])).rejects.toThrow(/own transaction/);
    const jump = (state: string) => asApp('update transactions set state = $2 where id = $1', [id, state]);
    await expect(jump('APPROVED')).rejects.toThrow(/not enough approvals/);
    await expect(jump('SETTLED')).rejects.toThrow(/illegal transaction state/);
    await expect(jump('CANCELLED')).rejects.toThrow(/no matching history/);
    ok(await b.act(id, 'reject', b.approver, { reason: 'Only a test' }));
    expect((await b.act(id, 'approve', b.approver, {})).code).toBe('APPROVAL_REFUSED');
  });

  it('database paths match the paths defined in code', async () => {
    const { rows } = await w.admin.query('select from_state, to_state from transaction_transitions');
    expect(rows.map((r) => `${r.from_state}>${r.to_state}`).sort()).toEqual(
      allTransitions()
        .map(([from, to]) => `${from}>${to}`)
        .sort(),
    );
  });
});
