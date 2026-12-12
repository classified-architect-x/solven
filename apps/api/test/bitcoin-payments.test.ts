import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BitcoinChain } from '../src/bitcoin/chain.js';
import { BITCOIN_NETWORKS } from '../src/bitcoin/network.js';
import { FakeBitcoin, FakeSource, strangersAddress } from './support/bitcoin.js';
import { BitcoinBusiness } from './support/bitcoin-business.js';
import { Business, ok } from './support/business.js';
import { World } from './support/harness.js';

const net = new FakeBitcoin();
const a = new FakeSource('one.example', net);
const b = new FakeSource('two.example', net);
const both = (over: Partial<FakeSource>) => [a, b].forEach((s) => void Object.assign(s, over));
const broadcasts = () => a.broadcasts + b.broadcasts;
let w: World;
const open = (values?: bigint[]) => BitcoinBusiness.open(w, net, values);
beforeAll(async () => {
  w = await World.start({ bitcoinChains: new Map([['signet', new BitcoinChain(BITCOIN_NETWORKS.signet, [a, b])]]) });
});
afterAll(() => w.stop());
beforeEach(() => both({ down: false, behind: 0, feeRate: 1, exaggerates: 1n, losesAnswers: false }));

describe('a Bitcoin payment', () => {
  it("is prepared, signed in the owner's wallet, sent, and recorded only when it is final", async () => {
    const x = await open();
    const address = strangersAddress();
    const id = await x.prepared({ beneficiaryId: await x.recipient(address) });
    expect((await x.b.balances()).COINS).toEqual({ ledger: '0.00160000', held: '0.00042000', available: '0.00118000' });
    const { bitcoin, providerMode } = await x.b.detail(id);
    expect([providerMode, bitcoin.status, bitcoin.recipientAddress, bitcoin.amount.minor, bitcoin.fee.minor]).toEqual(['sandbox', 'prepared', address, '40000', '141']);
    expect(bitcoin.change).toMatchObject({ address: x.wallet.address(1, 0), amount: { minor: '59859' } });

    const { psbt, txid } = ok(await x.step(id, 'unsigned'));
    expect((await x.ask(id)).answer).toMatch(/Waiting for you to sign/);
    expect(ok(await x.send(id, psbt)).sent).toBe(true);
    expect(await x.ask(id)).toMatchObject({ state: 'EXECUTING', answer: expect.stringMatching(/not in a block/) });
    net.mine();
    expect(await x.ask(id)).toMatchObject({ state: 'EXECUTING', answer: expect.stringMatching(/1 of 2/) });
    expect(await x.b.entriesFor(id)).toBe(0);
    net.mine();
    expect((await x.ask(id)).state).toBe('SETTLED');

    const after = await x.b.balances();
    expect(after.COINS).toEqual({ ledger: '0.00119859', held: '0.00000000', available: '0.00119859' });
    expect([after['NETWORK-FEES']?.ledger, after.OWED?.ledger]).toEqual(['0.00000141', '0.00040000']);
    expect(await x.b.detail(id)).toMatchObject({ providerReference: txid, feePaid: { minor: '141' }, bitcoin: { status: 'finished' } });
    expect((await x.refreshed()).difference.minor).toBe('0');
    expect([await x.b.imbalance(), await x.b.entriesFor(id)]).toEqual(['0', 1]);
  });

  it('is found on the network even when the owner sent it without telling SOLVEN', async () => {
    const x = await open();
    const { id, psbt } = await x.givenOut();
    const tx = x.wallet.sign(psbt);
    tx.finalize();
    net.accept(tx.hex);
    net.mine(2);
    expect((await x.ask(id)).state).toBe('SETTLED');
  });

  it('is never called final while a source is silent or behind', async () => {
    const x = await open();
    const { id, psbt } = await x.givenOut();
    ok(await x.send(id, psbt));
    net.mine(2);
    b.down = true;
    expect((await x.b.act(id, 'reconcile', x.b.treasurer)).status).toBe(503);
    Object.assign(b, { down: false, behind: 1 });
    expect((await x.ask(id)).state).toBe('EXECUTING');
    b.behind = 0;
    expect((await x.ask(id)).state).toBe('SETTLED');
  });

  it('is never called failed just because nobody has seen it, however long that lasts', async () => {
    const x = await open();
    const { id } = await x.givenOut();
    await w.admin.query(`update transactions set executed_at = now() - interval '90 days' where id = $1`, [id]);
    net.mine(500);
    expect((await x.ask(id)).state).toBe('EXECUTING');
    expect((await x.b.balances()).COINS?.held).toBe('0.00042000');
  });

  it('still counts as paid when the owner raises the fee, at the fee really paid', async () => {
    const x = await open([100_000n]);
    const address = strangersAddress();
    const { id, psbt } = await x.givenOut({ beneficiaryId: await x.recipient(address) });
    ok(await x.send(id, psbt));
    const change = { address: x.wallet.address(1, 0), amount: 59_000n };
    const bumped = net.accept(x.wallet.respend(psbt, [{ address, amount: 40_000n }, change]));
    expect((await x.ask(id)).answer).toMatch(/same coins in another transaction/);
    net.mine(2);
    const honest = b.transaction.bind(b);
    b.transaction = async (txid) => {
      const t = await honest(txid);
      return t && { ...t, fee: t.fee + 5_000n };
    };
    expect((await x.ask(id)).state).toBe('EXECUTING'); // one source alone cannot set the fee
    b.transaction = honest;
    expect((await x.ask(id)).state).toBe('SETTLED');
    expect(await x.b.detail(id)).toMatchObject({ providerReference: bumped, feePaid: { minor: '1000' } });
    expect((await x.refreshed()).difference.minor).toBe('0');
  });

  it('fails once the owner used its coins for something else, and only then frees the money', async () => {
    const x = await open([100_000n]);
    const { id, psbt } = await x.givenOut();
    net.accept(x.wallet.respend(psbt, [{ address: x.wallet.address(0, 5), amount: 99_800n }]));
    net.mine();
    expect((await x.ask(id)).state).toBe('EXECUTING');
    net.mine();
    expect((await x.ask(id)).state).toBe('FAILED');
    expect(await x.b.detail(id)).toMatchObject({ outcomeNote: expect.stringMatching(/^Never paid/), entryNumber: null });
    expect((await x.b.balances()).COINS).toMatchObject({ ledger: '0.00100000', held: '0.00000000' });
    expect((await x.refreshed()).difference.minor).toBe('-200'); // the other transaction's fee is for a person to record
  });

  it('warns not to pay again when the wallet paid the same recipient differently', async () => {
    const x = await open([100_000n]);
    const address = strangersAddress();
    const { id, psbt } = await x.givenOut({ beneficiaryId: await x.recipient(address) });
    const extra = { address: strangersAddress(), amount: 59_000n };
    net.accept(x.wallet.respend(psbt, [{ address, amount: 40_000n }, extra]));
    net.mine(2);
    expect((await x.ask(id)).state).toBe('FAILED');
    expect((await x.b.detail(id)).outcomeNote).toMatch(/Do not pay again/);
    expect(await x.b.entriesFor(id)).toBe(0);
  });

  it('does not call it paid when the recipient got another amount', async () => {
    const x = await open([100_000n]);
    const address = strangersAddress();
    const { id, psbt } = await x.givenOut({ beneficiaryId: await x.recipient(address) });
    const change = { address: x.wallet.address(1, 0), amount: 69_000n };
    net.accept(x.wallet.respend(psbt, [{ address, amount: 30_000n }, change]));
    net.mine(2);
    expect((await x.ask(id)).state).toBe('FAILED');
    expect((await x.b.detail(id)).outcomeNote).toMatch(/in a different way/);
  });

  it('uses only coins that are confirmed', async () => {
    const x = await open([20_000n]);
    net.fund(x.wallet.address(0, 1), 90_000n);
    const id = await x.approved({ amount: '0.0001', feeLimit: '0.00001' });
    ok(await x.execute(id));
    expect((await x.b.detail(id)).bitcoin).toMatchObject({ coins: 1, change: { amount: { minor: '9859' } } });
  });

  it('ends cleanly when SOLVEN stopped before the prepared payment was stored', async () => {
    const x = await open();
    const id = await x.approved();
    await w.admin.query(`create function lose_it() returns trigger language plpgsql as $$ begin raise exception 'disk full'; end $$`);
    await w.admin.query(`create trigger lose_it before insert on bitcoin_payments for each row when (new.transaction_id = '${id}') execute function lose_it()`);
    expect(ok(await x.execute(id)).state).toBe('OUTCOME_UNKNOWN');
    await w.admin.query('drop trigger lose_it on bitcoin_payments');
    expect((await x.ask(id)).state).toBe('FAILED'); // never stored, so nobody can have signed it
    expect((await x.b.balances()).COINS?.held).toBe('0.00000000');
  });

  it('can be withdrawn while nobody has it, and not afterwards', async () => {
    const x = await open([100_000n]);
    const first = await x.prepared();
    const before = broadcasts();
    expect(ok(await x.step(first, 'withdraw')).state).toBe('FAILED');
    expect((await x.step(first, 'unsigned')).status).toBe(409);
    const { id } = await x.givenOut(); // the coin is free again
    expect((await x.step(id, 'withdraw')).code).toBe('ALREADY_GIVEN_OUT');
    expect([await x.b.state(id), broadcasts()]).toEqual(['EXECUTING', before]);
    const force = (set: string) => w.admin.query(`update bitcoin_payments set ${set} where transaction_id = $1`, [id]);
    await expect(force('withdrawn_at = now()')).rejects.toThrow(/bitcoin_payment_withdrawn_unreleased/);
    await expect(force('released_at = null')).rejects.toThrow(/cannot be undone/);
  });

  it('never shares a coin with another unfinished payment, even when prepared at the same moment', async () => {
    const x = await open([50_000n, 50_000n, 50_000n]);
    const ids = [await x.approved({ amount: '0.0003' }), await x.approved({ amount: '0.0003' }), await x.approved({ amount: '0.0003' })];
    await Promise.all(ids.map(x.execute));
    const states = await Promise.all(ids.map(x.b.state));
    const going = states.filter((s) => s === 'EXECUTING').length;
    expect(going).toBeGreaterThan(0);
    expect(states.every((s) => s === 'EXECUTING' || s === 'FAILED')).toBe(true);
    const coins = await w.admin.query('select distinct txid, vout from bitcoin_payment_coins where wallet_id = $1 and reserved', [x.walletId]);
    expect(coins.rows).toHaveLength(going);
  });

  it('uses other coins and another change address for the next payment', async () => {
    const x = await open([50_000n, 50_000n]);
    const [one, two] = [await x.b.detail(await x.prepared({ amount: '0.0003' })), await x.b.detail(await x.prepared({ amount: '0.0003' }))];
    expect(one.bitcoin.txid).not.toBe(two.bitcoin.txid);
    expect([one.bitcoin.change.address, two.bitcoin.change.address]).toEqual([x.wallet.address(1, 0), x.wallet.address(1, 1)]);
    const third = await x.approved({ amount: '0.0002' });
    expect((await x.execute(third)).code).toBe('NOT_ENOUGH_COINS');
    expect(await x.b.state(third)).toBe('APPROVED');
  });
});

describe('what can stop a Bitcoin payment', () => {
  it('a changed signed payment is refused and never reaches the network', async () => {
    const x = await open([100_000n]);
    const { id, psbt } = await x.givenOut();
    const before = broadcasts();
    for (const [signed, code] of [
      [x.wallet.respend(psbt, [{ address: strangersAddress(), amount: 40_000n }]), 'SIGNED_PAYMENT_DIFFERENT'],
      [psbt, 'NOT_FULLY_SIGNED'],
      ['not a payment', 'UNREADABLE_PAYMENT'],
    ] as const)
      expect((await x.step(id, 'signed', { signed })).code).toBe(code);
    expect([broadcasts(), (await x.b.detail(id)).bitcoin.status]).toEqual([before, 'given_out']);
  });

  it('cannot be sent through SOLVEN before it was given out', async () => {
    const x = await open();
    const id = await x.prepared();
    const { rows } = await w.admin.query('select psbt from bitcoin_payments where transaction_id = $1', [id]);
    expect((await x.send(id, rows[0].psbt)).status).toBe(404);
  });

  it('a freeze stops preparing, giving out and sending', async () => {
    const x = await open([50_000n, 50_000n, 50_000n]);
    const small = { amount: '0.0003' };
    const [waiting, ready, out] = [await x.approved(small), await x.prepared(small), await x.givenOut(small)];
    const freeze = ok(await x.b.approver.post(`${x.b.url}/freezes`, { scope: 'provider', targetId: 'bitcoin-signet', reason: 'Something looks wrong' }));
    const before = broadcasts();
    expect((await x.execute(waiting)).code).toBe('POLICY_REFUSED');
    expect((await x.step(ready, 'unsigned')).code).toBe('POLICY_REFUSED');
    expect((await x.send(out.id, out.psbt)).code).toBe('POLICY_REFUSED');
    expect([broadcasts(), (await x.b.detail(ready)).bitcoin.status]).toEqual([before, 'prepared']);
    ok(await x.b.owner.post(`${x.b.url}/freezes/${freeze.id}/lift`, { reason: 'Checked' }));
    expect(ok(await x.send(out.id, out.psbt)).sent).toBe(true);
  });

  it('needs a person who may send payments, with a recent second factor', async () => {
    const x = await open();
    const id = await x.prepared();
    for (const p of [x.b.approver, await w.join(x.b.owner, x.b.org, 'viewer')]) {
      for (const [action, body] of [['unsigned'], ['signed', { signed: 'x' }], ['withdraw']] as const)
        expect((await x.b.act(id, `bitcoin/${action}`, p, body)).code).toBe('PERMISSION_DENIED');
    }
    x.b.treasurer.autoStepUp = false;
    w.advance(11 * 60);
    expect((await x.step(id, 'unsigned')).code).toBe('MFA_STEP_UP_REQUIRED');
  });

  it('the fee has a limit that people approve: needed, counted, and never passed', async () => {
    const x = await open();
    expect((await x.propose({ feeLimit: undefined })).code).toBe('FEE_LIMIT_NEEDED');
    expect((await x.b.propose({ feeLimit: '1.00' })).code).toBe('UNEXPECTED_FEE_LIMIT');
    const cash = { kind: 'external_payment', destinationAccountId: x.b.payables, beneficiaryId: await x.b.recipient(), feeLimit: '1.00' };
    expect((await x.b.propose(cash)).code).toBe('UNEXPECTED_FEE_LIMIT');
    expect(ok(await x.propose({ amount: '0.0016', feeLimit: '0.00000001' })).state).toBe('REJECTED');
    const tight = await open([100_000n]);
    await tight.approved({ amount: '0.0004', feeLimit: '0.0001' });
    expect(ok(await tight.propose({ amount: '0.0005', feeLimit: '0.00000001' })).state).toBe('REJECTED'); // 0.0005 is set aside for the first
    ok(await tight.b.setLimits({ currency: 'TBTC', perTransactionMax: '0.0006', dailyMax: '0.0006', autoApproveMax: '0', dualApprovalMin: '0.0006' }));
    expect(ok(await tight.propose({ amount: '0.0001', feeLimit: '0.00000001' })).state).toBe('BLOCKED');
    const id = await x.approved({ feeLimit: '0.00001' });
    both({ feeRate: 50 });
    expect((await x.execute(id)).code).toBe('FEE_ABOVE_LIMIT');
    expect(await x.b.state(id)).toBe('APPROVED');
    b.feeRate = 1; // one sensible answer is enough
    expect(ok(await x.execute(id)).state).toBe('EXECUTING');
  });

  it('an unreachable or lying source leaves the payment approved and nothing prepared', async () => {
    const x = await open();
    const id = await x.approved();
    both({ down: true });
    expect((await x.execute(id)).status).toBe(503);
    both({ down: false, exaggerates: 3n });
    expect((await x.execute(id)).code).toBe('BITCOIN_SOURCE_WRONG');
    expect([await x.b.state(id), (await x.b.detail(id)).bitcoin]).toEqual(['APPROVED', null]);
    const { events } = ok(await x.b.owner.get(`${x.b.url}/security-events`));
    expect(events[0]).toMatchObject({ type: 'bitcoin.source_wrong', severity: 'critical' });
  });

  it('a lost answer while sending is not mistaken for failure, and sending again is harmless', async () => {
    const x = await open();
    const { id, psbt } = await x.givenOut();
    both({ down: true });
    expect(ok(await x.send(id, psbt))).toMatchObject({ sent: false, message: expect.stringMatching(/again is safe/) });
    expect(await x.b.state(id)).toBe('EXECUTING');
    Object.assign(a, { down: false, losesAnswers: true });
    expect(ok(await x.send(id, psbt)).sent).toBe(true);
    expect(ok(await x.send(id, psbt)).sent).toBe(true);
    both({ down: false });
    net.mine(2);
    expect((await x.ask(id)).state).toBe('SETTLED');
    expect(await x.b.entriesFor(id)).toBe(1);
  });

  it('a refusal by the network is passed on, and changes nothing', async () => {
    const x = await open([100_000n]);
    const { id, psbt } = await x.givenOut();
    net.accept(x.wallet.respend(psbt, [{ address: x.wallet.address(0, 7), amount: 99_000n }]));
    net.mine();
    expect(ok(await x.send(id, psbt))).toMatchObject({ sent: false, message: expect.stringMatching(/missingorspent/) });
    expect(await x.b.state(id)).toBe('EXECUTING');
  });

  it('paying the same wallet, or too little, is refused before anything is prepared', async () => {
    const x = await open();
    const self = await x.approved({ beneficiaryId: await x.recipient(x.wallet.address(0, 3)) });
    expect((await x.execute(self)).code).toBe('PAYING_YOURSELF');
    expect((await x.execute(await x.approved({ amount: '0.00000100' }))).code).toBe('AMOUNT_TOO_SMALL');
  });

  it('the ledger entry must match what left the wallet, or the database refuses it', async () => {
    const x = await open();
    const { id, psbt } = await x.givenOut();
    ok(await x.send(id, psbt));
    net.mine(2);
    expect((await x.ask(id)).state).toBe('SETTLED');
    await expect(w.admin.query('update transactions set fee_paid = fee_paid + 1 where id = $1', [id])).rejects.toThrow(/does not match the payment/);
  });
});

describe('an approval is for particular account details', () => {
  it('changing them afterwards stops the payment at every later step', async () => {
    const x = await open([50_000n, 50_000n, 50_000n]);
    const swap = async (id: string) => ok(await x.b.treasurer.put(`${x.b.url}/recipients/${id}/account`, { accountNumber: strangersAddress() }));
    const people = await Promise.all([1, 2, 3, 4].map(() => x.recipient()));
    const to = (i: number) => ({ beneficiaryId: people[i], amount: '0.0002' });
    const proposed = ok(await x.propose(to(0)));
    if (proposed.state === 'UNDER_REVIEW') ok(await x.b.act(proposed.id, 'clear-review', x.b.approver, { reason: 'Expected' }));
    const [approved, prepared, out] = [await x.approved(to(1)), await x.prepared(to(2)), await x.givenOut(to(3))];
    for (const p of people) await swap(p);
    expect((await x.b.act(proposed.id, 'approve', x.b.approver, {})).code).toBe('RECIPIENT_CHANGED');
    expect((await x.execute(approved)).code).toBe('RECIPIENT_CHANGED');
    expect((await x.step(prepared, 'unsigned')).code).toBe('RECIPIENT_CHANGED');
    expect((await x.send(out.id, out.psbt)).code).toBe('RECIPIENT_CHANGED');
    expect(await x.b.state(approved)).toBe('APPROVED');
  });

  it('holds for ordinary payments too, and a fresh proposal uses the new details', async () => {
    const c = await Business.open(w);
    const person = await c.recipient();
    const id = await c.approved(c.payment(person));
    ok(await c.treasurer.put(`${c.url}/recipients/${person}/account`, { accountNumber: '62009999' }));
    expect((await c.act(id, 'execute', c.treasurer)).code).toBe('RECIPIENT_CHANGED');
    expect(await c.entriesFor(id)).toBe(0);
    ok(await c.act(id, 'cancel', c.treasurer, { reason: 'Details changed' }));
    expect(ok(await c.act(await c.approved(c.payment(person)), 'execute', c.treasurer)).state).toBe('SETTLED');
  });
});
