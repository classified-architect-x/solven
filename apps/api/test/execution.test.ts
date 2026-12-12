import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PaymentInstruction, PaymentProvider } from '../src/payments/provider.js';
import { Business, ok } from './support/business.js';
import { World } from './support/harness.js';

let w: World;
let b: Business;
beforeAll(async () => {
  w = await World.start();
  b = await Business.open(w);
});
afterAll(() => w.stop());

describe('carrying out a transfer', () => {
  it('posts exactly once, however many times it is asked', async () => {
    const before = await b.balances();
    const id = await b.approved(b.propose({ amount: '250.00' }));
    expect((await b.balances()).BANK).toMatchObject({ ledger: before.BANK?.ledger, held: '250.00' });
    const results = await Promise.all([1, 2, 3, 4, 5].map(() => b.act(id, 'execute', b.treasurer)));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(await b.entriesFor(id)).toBe(1);
    const after = await b.balances();
    expect(Number(before.BANK?.ledger) - Number(after.BANK?.ledger)).toBe(250);
    expect(after.BANK?.held).toBe('0.00');
    expect(await b.imbalance()).toBe('0');
  });

  it.each(['organisation', 'account'] as const)('a freeze on the %s set after approval stops it; lifting it lets it continue', async (scope) => {
    const id = await b.approved(b.propose({ amount: '20.00' }));
    const freeze = ok(await b.approver.post(`${b.url}/freezes`, { scope, ...(scope === 'account' ? { targetId: b.bank } : {}), reason: 'Something looks wrong' }));
    expect((await b.act(id, 'execute', b.treasurer)).code).toBe('POLICY_REFUSED');
    expect([await b.state(id), await b.entriesFor(id)]).toEqual(['APPROVED', 0]);
    ok(await b.owner.post(`${b.url}/freezes/${freeze.id}/lift`, { reason: 'Checked' }));
    expect(ok(await b.act(id, 'execute', b.treasurer)).state).toBe('SETTLED');
  });

  it('a platform-wide freeze stops it too', async () => {
    const id = await b.approved(b.propose({ amount: '20.00' }));
    await w.admin.query('update platform_controls set global_freeze = true');
    const during = await b.act(id, 'execute', b.treasurer);
    await w.admin.query('update platform_controls set global_freeze = false');
    expect(during.code).toBe('POLICY_REFUSED');
    expect(ok(await b.act(id, 'execute', b.treasurer)).state).toBe('SETTLED');
  });

  it('money set aside for an approved payment cannot be posted away or promised twice', async () => {
    const c = await Business.open(w, { funds: '1000.00' });
    const first = await c.approved(c.propose({ amount: '900.00' }));
    expect(ok(await c.propose({ amount: '200.00' })).state).toBe('REJECTED');
    expect((await c.post(c.payables, c.bank, '500.00')).code).toBe('FUNDS_HELD');
    expect(ok(await c.act(first, 'execute', c.treasurer)).state).toBe('SETTLED');
  });

  it('is refused once the person who started it has left', async () => {
    const c = await Business.open(w);
    const leaver = await w.join(c.owner, c.org, 'operator');
    const id = await c.approved(c.propose({ amount: '50.00' }, randomUUID(), leaver));
    ok(await c.owner.delete(`${c.url}/members/${leaver.id}`));
    expect((await c.act(id, 'execute', c.treasurer)).code).toBe('POLICY_REFUSED');
  });

  it('holds the daily limit against proposals made at the same moment', async () => {
    const c = await Business.open(w, { funds: '50000.00' });
    // Enough ordinary history for small transfers to count as low risk.
    for (let i = 0; i < 5; i++) ok(await c.act(await c.approved(c.propose({ amount: '10.00' })), 'execute', c.treasurer));
    await w.admin.query(`update ledger_accounts set created_at = now() - interval '30 days' where org_id = $1`, [c.org]);
    ok(await c.setLimits({ autoApproveMax: '45.00', dailyMax: '130.00', perTransactionMax: '130.00' }));
    const results = await Promise.all(Array.from({ length: 8 }, () => c.propose({ amount: '30.00' })));
    const states = results.map((r) => ok(r).state);
    // 50 already used, so two more of 30 fit under 130 and a third does not.
    expect(states.filter((s) => s === 'APPROVED')).toHaveLength(2);
    expect(states.filter((s) => s === 'BLOCKED')).toHaveLength(6);
  });

  it('many transfers both ways at once never lose, create or overdraw money', async () => {
    const c = await Business.open(w, { funds: '3000.00' });
    ok(await c.setLimits({ dailyMax: '1000000.00', dualApprovalMin: '900000.00' }));
    const ids: string[] = [];
    for (let i = 0; i < 9; i++) {
      const [from, to] = i % 2 ? [c.savings, c.bank] : [c.bank, c.savings];
      ids.push(await c.approved(c.propose({ sourceAccountId: from, destinationAccountId: to, amount: `${(i + 1) * 17}.31` })));
    }
    const results = await Promise.all(ids.map((id) => c.act(id, 'execute', c.treasurer)));
    expect(results.every((r) => r.status === 200)).toBe(true);
    const after = await c.balances();
    expect((Number(after.BANK?.ledger) + Number(after.SAVINGS?.ledger)).toFixed(2)).toBe('8000.00');
    expect(await c.imbalance()).toBe('0');
    for (const id of ids) expect(await c.entriesFor(id)).toBe(1);
  });
});

describe('payments through a provider', () => {
  const send = async (ending: string) => {
    const id = await b.approved(b.payment(await b.recipient(ending), '120.00'));
    return { id, state: ok(await b.act(id, 'execute', b.treasurer)).state as string };
  };

  it('settles, and shows plainly that it was simulated', async () => {
    const { id, state } = await send('1111');
    expect(state).toBe('SETTLED');
    expect(await b.detail(id)).toMatchObject({ provider: 'simulator', providerMode: 'simulated', initiatedBy: { id: b.treasurer.id }, approvals: [{ name: 'approver' }] });
  });

  it('a refusal leaves the ledger exactly as it was', async () => {
    const before = await b.balances();
    const { id, state } = await send('0002');
    expect([state, await b.entriesFor(id)]).toEqual(['FAILED', 0]);
    expect(await b.balances()).toEqual(before);
  });

  it('a lost answer is never called a failure, cannot be resent or cancelled, and posts once when confirmed', async () => {
    const { id, state } = await send('0003');
    expect(state).toBe('OUTCOME_UNKNOWN');
    expect((await b.balances()).BANK?.held).toBe('120.00');
    expect((await b.act(id, 'execute', b.treasurer)).code).toBe('EXECUTION_REFUSED');
    expect((await b.act(id, 'cancel', b.owner, { reason: 'Give up' })).code).toBe('WRONG_STATE');
    const answers = await Promise.all([1, 2, 3].map(() => b.act(id, 'reconcile', b.treasurer)));
    expect(answers.some((r) => r.body.state === 'SETTLED')).toBe(true);
    expect([await b.state(id), await b.entriesFor(id)]).toEqual(['SETTLED', 1]);
  });

  it('a payment the provider never received is released only after asking', async () => {
    const before = await b.balances();
    const { id, state } = await send('0004');
    expect(state).toBe('OUTCOME_UNKNOWN');
    expect(ok(await b.act(id, 'reconcile', b.treasurer))).toMatchObject({ state: 'FAILED', answer: 'The provider never received it. No money moved.' });
    expect(await b.balances()).toEqual(before);
  });

  it('an accepted payment stays unfinished until the provider says it is done', async () => {
    const { id, state } = await send('0005');
    expect(state).toBe('EXECUTING');
    expect(ok(await b.act(id, 'reconcile', b.treasurer)).state).toBe('EXECUTING');
    expect(await b.entriesFor(id)).toBe(0);
    expect(ok(await b.act(id, 'reconcile', b.treasurer)).state).toBe('SETTLED');
    expect(await b.imbalance()).toBe('0');
  });

  it('changed bank details force a review by someone else before approval', async () => {
    const to = await b.recipient('2222');
    ok(await b.treasurer.put(`${b.url}/recipients/${to}/account`, { accountNumber: '62003333' }));
    const { id, state } = ok(await b.payment(to));
    expect(state).toBe('UNDER_REVIEW');
    expect((await b.act(id, 'approve', b.approver, {})).code).toBe('APPROVAL_REFUSED');
    expect(ok(await b.act(id, 'clear-review', b.approver, { reason: 'Phoned the supplier' })).state).toBe('AWAITING_APPROVAL');
    expect(ok(await b.act(id, 'approve', b.approver, {})).state).toBe('APPROVED');
    expect(ok(await b.act(id, 'execute', b.treasurer)).state).toBe('SETTLED');
  });

  it('keeps account numbers encrypted and out of the logs', async () => {
    ok(await b.treasurer.post(`${b.url}/recipients`, { name: 'Hidden', country: 'ZA', currency: 'ZAR', accountNumber: '987654321001111' }));
    const { rows } = await w.admin.query('select row_to_json(x)::text as t from beneficiaries x union all select detail::text from audit_events');
    expect(rows.map((r) => r.t).join() + w.logs.join()).not.toContain('987654321001111');
  });
});

describe('a real-money connection', () => {
  it('is refused even with approval forced into the database, and is never contacted', async () => {
    const sent: PaymentInstruction[] = [];
    const live: PaymentProvider = {
      id: 'some-bank',
      name: 'Some bank',
      mode: 'live',
      absenceIsFinalAfterMs: 0,
      submit: async (i) => {
        sent.push(i);
        return { status: 'settled', reference: 'x' };
      },
      lookup: async () => ({ status: 'not_found' }),
    };
    const world = await World.start({ paymentProvider: live });
    const c = await Business.open(world);
    const { id, state } = ok(await c.payment(await c.recipient()));
    expect(state).toBe('HELD'); // nothing can screen it yet, so it is never called clear
    await world.admin.query('begin');
    await world.admin.query('alter table transactions disable trigger user');
    await world.admin.query(`update transactions set state = 'APPROVED', required_approvals = 0 where id = $1`, [id]);
    await world.admin.query('alter table transactions enable trigger user');
    await world.admin.query('commit');
    const refused = await c.act(id, 'execute', c.treasurer);
    await world.stop();
    expect(refused.code).toBe('LIVE_PAYMENTS_DISABLED');
    expect(sent).toEqual([]);
  });
});
