import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { BitcoinChain } from '../src/bitcoin/chain.js';
import { BITCOIN_NETWORKS } from '../src/bitcoin/network.js';
import type { LookupResult, PaymentProvider } from '../src/payments/provider.js';
import { FakeBitcoin, FakeSource } from './support/bitcoin.js';
import { BitcoinBusiness } from './support/bitcoin-business.js';
import { Business, ok } from './support/business.js';
import { World } from './support/harness.js';

/** A bank that answers however the test needs, and counts how often it is asked or told to pay. */
const accepted: LookupResult = { status: 'accepted', reference: 'B1' };
const settled: LookupResult = { status: 'settled', reference: 'B1' };
const bank = { answer: accepted as LookupResult | Error, submits: 0, lookups: 0 };
const provider: PaymentProvider = {
  id: 'test-bank',
  name: 'Test bank',
  mode: 'sandbox',
  absenceIsFinalAfterMs: 0,
  submit: async () => {
    bank.submits++;
    return { status: 'accepted', reference: 'B1' };
  },
  lookup: async () => {
    bank.lookups++;
    if (bank.answer instanceof Error) throw bank.answer;
    return bank.answer;
  },
};
const net = new FakeBitcoin();
const a = new FakeSource('one.example', net);
const b = new FakeSource('two.example', net);
let w: World;
beforeAll(async () => {
  w = await World.start({ paymentProvider: provider, bitcoinChains: new Map([['signet', new BitcoinChain(BITCOIN_NETWORKS.signet, [a, b])]]) });
});
afterAll(() => w.stop());
beforeEach(async () => {
  Object.assign(bank, { answer: accepted, submits: 0, lookups: 0 });
  for (const s of [a, b]) Object.assign(s, { down: false, behind: 0 });
  // Leave nothing over for the next test to follow.
  await w.admin.query(`update transactions set next_check_at = now() + interval '1 year'`);
  await w.admin.query(`update bitcoin_wallets set next_refresh_at = now() + interval '1 year'`);
});

const round = () => w.app.tracker.runOnce();
const due = (id: string) => w.admin.query('update transactions set next_check_at = now() where id = $1', [id]);
const followed = async (id: string) => {
  await due(id);
  await round();
};
const alertsOf = async (c: Business) => ok(await c.owner.get(`${c.url}/alerts`)).alerts as { kind: string; message: string }[];
const kinds = async (c: Business) => (await alertsOf(c)).map((x) => x.kind).sort();
const age = (id: string, column: string, interval: string) => w.admin.query(`update transactions set ${column} = now() - interval '${interval}' where id = $1`, [id]);
const sentPayment = async (c: Business) => {
  const id = await c.approved(c.payment(await c.recipient(), '120.00'));
  expect(ok(await c.act(id, 'execute', c.treasurer)).state).toBe('EXECUTING');
  return id;
};

describe('following payments without anyone asking', () => {
  it('settles one that the bank confirmed, once, in the name of SOLVEN, and never sends it again', async () => {
    const c = await Business.open(w);
    const id = await sentPayment(c);
    await followed(id);
    expect(await c.detail(id)).toMatchObject({ state: 'EXECUTING', lastAnswer: 'The provider has accepted it but not finished yet.', lastCheckedAt: expect.any(String) });
    bank.answer = settled;
    await followed(id);
    await followed(id);
    const t = await c.detail(id);
    expect(t).toMatchObject({ state: 'SETTLED', providerReference: 'B1' });
    expect(t.history.at(-1)).toMatchObject({ to: 'SETTLED', actor: 'SOLVEN' });
    expect([await c.entriesFor(id), await c.imbalance(), bank.submits]).toEqual([1, '0', 1]);
    expect(ok(await c.owner.get(`${c.url}/journal`)).entries[0]).toMatchObject({ transactionId: id, postedBy: 'SOLVEN' });
    const { events } = ok(await c.owner.get(`${c.url}/audit`));
    expect(events[0]).toMatchObject({ action: 'transaction.settled', actorType: 'system', actorId: 'solven', requestId: expect.stringMatching(/^tracking-/) });
    expect(ok(await c.owner.get(`${c.url}/audit/verification`)).intact).toBe(true);
    const message = expect.stringMatching(/^Test: 120\.00 ZAR to Supplier .* is confirmed and in the ledger\.$/);
    expect((await alertsOf(c))[0]).toMatchObject({ kind: 'payment_confirmed', severity: 'info', canDismiss: true, link: `transactions/${id}`, message });
  });

  it('records a refusal, gives the money back, and says so', async () => {
    const c = await Business.open(w);
    const id = await sentPayment(c);
    bank.answer = { status: 'failed', reason: 'The account is closed.' };
    await followed(id);
    expect([await c.state(id), (await c.balances()).BANK?.held]).toEqual(['FAILED', '0.00']);
    expect((await alertsOf(c))[0]).toMatchObject({ kind: 'payment_failed', severity: 'warning', message: expect.stringMatching(/failed\. The account is closed\./) });
  });

  it('leaves everything as it is while the bank does not answer, and warns after half an hour', async () => {
    const c = await Business.open(w);
    const id = await sentPayment(c);
    bank.answer = new Error('connection refused');
    await followed(id);
    expect([await c.state(id), await kinds(c)]).toEqual(['EXECUTING', []]);
    await age(id, 'check_failing_since', '31 minutes');
    await followed(id);
    expect(await kinds(c)).toEqual(['payment_unreachable']);
    bank.answer = accepted;
    await followed(id);
    expect([await c.state(id), await kinds(c)]).toEqual(['EXECUTING', []]); // solved, so it closed itself
  });

  it('asks less and less often', async () => {
    const c = await Business.open(w);
    const id = await sentPayment(c);
    const wait = async () => {
      await followed(id);
      const { rows } = await w.admin.query('select round(extract(epoch from next_check_at - now()) / 60)::int as m from transactions where id = $1', [id]);
      return rows[0].m;
    };
    bank.answer = { ...accepted, underWay: false };
    const minutes = [await wait()];
    await age(id, 'executed_at', '2 hours');
    minutes.push(await wait());
    await age(id, 'executed_at', '3 days');
    minutes.push(await wait());
    expect(minutes).toEqual([2, 10, 60]);
    const before = bank.lookups;
    await round();
    expect(bank.lookups).toBe(before); // not due yet
  });

  it('finds a payment again after SOLVEN stopped in the middle', async () => {
    const c = await Business.open(w);
    const id = await sentPayment(c);
    bank.answer = { status: 'not_found' };
    await followed(id);
    expect(await c.state(id)).toBe('EXECUTING'); // it may still be on its way
    await age(id, 'executed_at', '2 minutes');
    await followed(id);
    expect(await c.state(id)).toBe('FAILED');
  });

  it('keeps trying when the ledger refuses to record a confirmed payment, and calls a person', async () => {
    const c = await Business.open(w);
    const id = await sentPayment(c);
    bank.answer = settled;
    const account = (status: string) => w.admin.query('update ledger_accounts set status = $2 where id = $1', [c.payables, status]);
    await account('closed');
    await followed(id);
    expect([await c.state(id), await c.entriesFor(id)]).toEqual(['EXECUTING', 0]);
    const message = expect.stringMatching(/One of these accounts is closed/);
    expect((await alertsOf(c))[0]).toMatchObject({ kind: 'payment_not_recorded', severity: 'critical', canDismiss: false, message });
    await round();
    expect(await kinds(c)).toEqual(['payment_not_recorded']); // still true, so still there
    await account('active');
    await followed(id);
    expect([await c.state(id), await kinds(c)]).toEqual(['SETTLED', ['payment_confirmed']]);
  });

  it('several copies at once still record it once', async () => {
    const c = await Business.open(w);
    const ids = [await sentPayment(c), await sentPayment(c), await sentPayment(c)];
    bank.answer = settled;
    const second = await World.start({ paymentProvider: provider });
    try {
      for (const id of ids) await due(id);
      await Promise.all([round(), second.app.tracker.runOnce()]);
      await Promise.all([round(), second.app.tracker.runOnce()]);
    } finally {
      await second.stop();
    }
    for (const id of ids) expect([await c.state(id), await c.entriesFor(id)]).toEqual(['SETTLED', 1]);
    expect(bank.lookups).toBe(3);
  });

  it('a frozen organisation is still followed; a suspended one and read-only mode are not', async () => {
    const c = await Business.open(w);
    const id = await sentPayment(c);
    bank.answer = settled;
    ok(await c.owner.post(`${c.url}/freezes`, { scope: 'organisation', reason: 'Looking into it' }));
    const organisation = (status: string) => w.admin.query('update organisations set status = $2 where id = $1', [c.org, status]);
    await organisation('suspended');
    await followed(id);
    await organisation('active');
    expect([await c.state(id), bank.lookups]).toEqual(['EXECUTING', 0]);
    await w.admin.query('update platform_controls set read_only = true');
    await followed(id);
    await w.admin.query('update platform_controls set read_only = false');
    expect([await c.state(id), bank.lookups]).toEqual(['EXECUTING', 0]);
    await followed(id);
    expect(await c.state(id)).toBe('SETTLED'); // the money had already moved; a freeze does not change that
  });
});

describe('what SOLVEN may do by itself', () => {
  it('is only to record an outcome: the database refuses it every other step', async () => {
    const c = await Business.open(w);
    const { id, state } = ok(await c.payment(await c.recipient(), '700.00'));
    // Steps that are allowed from here for a person, tried without one.
    const steps = state === 'UNDER_REVIEW' ? ['AWAITING_APPROVAL', 'REJECTED', 'CANCELLED'] : ['APPROVED', 'REJECTED', 'CANCELLED'];
    const add = (step: string, on: string) =>
      w.admin.query('insert into transaction_events (org_id, transaction_id, to_state, actor_id, reason) values ($1, $2, $3, null, $4)', [c.org, on, step, 'by itself']);
    for (const step of steps) await expect(add(step, id), step).rejects.toThrow(/automatic_steps_are_outcomes/);
    const ready = await c.approved(c.payment(await c.recipient(), '700.00'));
    await expect(add('EXECUTING', ready)).rejects.toThrow(/automatic_steps_are_outcomes/);
    const entry = w.admin.query(`insert into journal_entries (org_id, kind, description, posted_by) values ($1, 'manual', 'by itself', null)`, [c.org]);
    await expect(entry).rejects.toThrow(/automatic_entries_are_payments/);
  });

  it('cannot be asked for over the network, and its claims reveal only identifiers', async () => {
    const { body } = await w.anonymous().get('/openapi.json');
    expect(Object.keys(body.paths).filter((p) => /track|follow|claim|sweep/.test(p))).toEqual([]);
    const app = new pg.Client({ connectionString: inject('appUrl') });
    await app.connect();
    try {
      expect((await app.query('select * from tracking_claim_payments(0)')).fields.map((f) => f.name)).toEqual(['org_id', 'transaction_id']);
      for (const sql of ['select * from alert_conditions', 'delete from alerts', 'update alerts set sent_at = now()', `insert into alert_kinds values ('x', 'info', 'x', true)`])
        await expect(app.query(sql), sql).rejects.toThrow(/permission denied/);
      expect((await app.query('select * from alerts')).rows).toEqual([]);
      const open = `select p.proname from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) g
        where p.proname ~ '^(tracking|alerts)_' and g.grantee = 0`;
      expect((await w.admin.query(open)).rows).toEqual([]); // nobody but SOLVEN's own roles may call them
    } finally {
      await app.end();
    }
  });
});

describe('following Bitcoin', () => {
  it('settles a payment from signature to ledger with nobody pressing anything', async () => {
    const x = await BitcoinBusiness.open(w, net);
    const { id, psbt } = await x.givenOut();
    await followed(id);
    expect((await x.b.detail(id)).lastAnswer).toMatch(/Waiting for you to sign/);
    const tx = x.wallet.sign(psbt);
    tx.finalize();
    net.accept(tx.hex); // sent from the owner's own wallet
    await followed(id);
    expect((await x.b.detail(id)).lastAnswer).toMatch(/not in a block yet/);
    net.mine(2);
    await followed(id);
    expect(await x.b.state(id)).toBe('SETTLED');
    await round(); // the finished payment made the wallet's last reading out of date
    expect(ok(await x.b.owner.get(x.url)).wallets[0]).toMatchObject({ confirmed: { minor: '119859' }, difference: { minor: '0' } });
    expect(await kinds(x.b)).toEqual(['payment_confirmed']);
  });

  it('does not ask the network about a payment nobody has received yet', async () => {
    const x = await BitcoinBusiness.open(w, net);
    const id = await x.prepared();
    const before = a.calls + b.calls;
    await w.admin.query(`update bitcoin_wallets set next_refresh_at = now() + interval '1 year'`);
    await followed(id);
    expect([a.calls + b.calls - before, (await x.b.detail(id)).lastAnswer]).toEqual([0, 'Prepared. It has not been given out for signing yet.']);
  });

  it('reminds about a signature after a day, and about a stuck payment after six hours', async () => {
    const x = await BitcoinBusiness.open(w, net);
    const { id, psbt } = await x.givenOut();
    await followed(id);
    expect(await kinds(x.b)).toEqual([]);
    await w.admin.query(`update bitcoin_payments set prepared_at = now() - interval '25 hours' where transaction_id = $1`, [id]);
    await followed(id);
    expect((await alertsOf(x.b))[0]).toMatchObject({ kind: 'payment_waiting', message: expect.stringMatching(/waiting more than a day for a signature/) });
    ok(await x.send(id, psbt));
    await followed(id);
    expect(await kinds(x.b)).toEqual([]);
    await age(id, 'accepted_at', '7 hours');
    await followed(id);
    expect((await alertsOf(x.b))[0]).toMatchObject({ kind: 'payment_slow', message: expect.stringMatching(/raise its fee in your wallet/) });
  });

  it('notices coins that arrive, until someone explains them in the ledger', async () => {
    const x = await BitcoinBusiness.open(w, net, []);
    net.fund(x.wallet.address(0, 0), 25_000n);
    await w.admin.query('update bitcoin_wallets set next_refresh_at = now() where id = $1', [x.walletId]);
    await round();
    const message = 'Test wallet holds 0.00025000 TBTC more than the ledger says. Post an entry that explains it.';
    expect((await alertsOf(x.b))[0]).toMatchObject({ kind: 'wallet_differs', severity: 'info', link: 'bitcoin', canDismiss: false, message });
    ok(await x.b.post(x.coins, await x.account('GIFTS', 'REVENUE'), '0.00025'));
    await round();
    expect(await kinds(x.b)).toEqual([]);
  });

  it('a source that is down delays, and changes nothing else', async () => {
    const x = await BitcoinBusiness.open(w, net);
    const { id, psbt } = await x.givenOut();
    ok(await x.send(id, psbt));
    net.mine(2);
    b.down = true;
    await followed(id);
    expect(await x.b.state(id)).toBe('EXECUTING');
    b.down = false;
    await followed(id);
    expect(await x.b.state(id)).toBe('SETTLED');
  });
});
