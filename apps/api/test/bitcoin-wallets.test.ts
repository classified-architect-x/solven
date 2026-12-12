import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BitcoinChain } from '../src/bitcoin/chain.js';
import { BITCOIN_NETWORKS } from '../src/bitcoin/network.js';
import { FakeBitcoin, FakeSource, OwnersWallet, strangersAddress } from './support/bitcoin.js';
import { BitcoinBusiness } from './support/bitcoin-business.js';
import { ok } from './support/business.js';
import { World } from './support/harness.js';

const { signet, mainnet } = BITCOIN_NETWORKS;
const net = new FakeBitcoin();
const real = new FakeBitcoin(mainnet);
const a = new FakeSource('one.example', net);
const b = new FakeSource('two.example', net);
let w: World;
const open = (values?: bigint[]) => BitcoinBusiness.open(w, net, values);
beforeAll(async () => {
  const chains = [new BitcoinChain(signet, [a, b]), new BitcoinChain(mainnet, [new FakeSource('real.example', real)])];
  w = await World.start({ bitcoinChains: new Map(chains.map((c) => [c.network.id, c])) });
});
afterAll(() => w.stop());
beforeEach(() => {
  b.down = false;
});

describe('linking a wallet', () => {
  it('shows its balance and next address, and never gives the descriptor back or stores it readably', async () => {
    const x = await open();
    const view = await x.refreshed();
    expect(view).toMatchObject({ confirmed: { amount: '0.00160000', currency: 'TBTC' }, pending: { minor: '0' }, difference: { minor: '0' }, unfinishedPayments: 0 });
    expect(ok(await x.b.owner.get(`${x.url}/${x.walletId}/receive`))).toEqual({ address: x.wallet.address(0, 2), index: 2 });
    const stored = await w.admin.query('select * from bitcoin_wallets where id = $1', [x.walletId]);
    const trail = JSON.stringify(ok(await x.b.owner.get(`${x.b.url}/audit`)));
    expect(trail).toContain('bitcoin.wallet_linked');
    for (const text of [JSON.stringify(stored.rows), JSON.stringify(view), trail, w.logs.join('\n')]) expect(text).not.toContain(x.wallet.publicKey);
  });

  it('gives the first address to compare, and shows coins that arrive before the ledger knows them', async () => {
    const x = await open([]);
    const second = new OwnersWallet();
    const linked = ok(await x.link({ descriptor: second.descriptor, ledgerAccountId: await x.account('MORE', 'ASSET') }));
    expect(linked.firstAddress).toBe(second.address(0, 0));
    net.fund(x.wallet.address(0, 0), 7_000n);
    expect(await x.refreshed()).toMatchObject({ confirmed: { minor: '0' }, pending: { minor: '7000' }, difference: { minor: '7000' } });
  });

  it('refuses private keys without keeping them, and raises an alarm', async () => {
    const x = await open([]);
    const secret = new OwnersWallet();
    const res = await x.link({ descriptor: secret.describe(secret.privateKey) });
    expect([res.status, res.code]).toEqual([422, 'PRIVATE_KEY_REFUSED']);
    expect(w.logs.join('\n')).not.toContain(secret.privateKey);
    const { events } = ok(await x.b.owner.get(`${x.b.url}/security-events`));
    expect(events[0]).toMatchObject({ type: 'bitcoin.private_key_refused', severity: 'critical' });
  });

  it('is for owners and admins, once per wallet and account, with the right accounts', async () => {
    const x = await open([]);
    const fresh = () => new OwnersWallet().descriptor;
    const spare = await x.account('SPARE', 'ASSET');
    expect((await x.b.treasurer.post(x.url, { name: 'Mine', network: 'signet', descriptor: fresh(), ledgerAccountId: spare, feeAccountId: x.fees })).code).toBe(
      'PERMISSION_DENIED',
    );
    expect((await x.link({ descriptor: fresh() })).code).toBe('ACCOUNT_LINKED');
    expect((await x.link({ ledgerAccountId: spare })).code).toBe('WALLET_ALREADY_LINKED');
    expect((await x.link({ descriptor: fresh(), ledgerAccountId: x.owed })).code).toBe('WRONG_ACCOUNT');
    expect((await x.link({ descriptor: fresh(), ledgerAccountId: x.b.bank })).code).toBe('WRONG_ACCOUNT');
    expect((await x.link({ descriptor: fresh(), ledgerAccountId: spare, feeAccountId: x.coins })).code).toBe('WRONG_ACCOUNT');
    expect((await x.link({ network: 'mainnet' })).code).toBe('INVALID_DESCRIPTOR');
  });

  it('is invisible to other organisations', async () => {
    const [x, other] = [await open([]), await open([])];
    for (const [method, path] of [
      ['GET', ''],
      ['POST', `/${x.walletId}/refresh`],
      ['GET', `/${x.walletId}/receive`],
      ['POST', `/${x.walletId}/archive`],
    ] as const) {
      expect((await other.b.owner.send(method, `${x.url}${path}`)).status).toBe(404);
      if (path) expect((await other.b.owner.send(method, `${other.url}${path}`)).status).toBe(404);
    }
    expect(ok(await other.b.owner.get(other.url)).wallets).toHaveLength(1);
  });

  it('can be undone once nothing is unfinished, after which the account cannot pay', async () => {
    const x = await open();
    const id = await x.prepared();
    const archive = () => x.b.owner.post(`${x.url}/${x.walletId}/archive`);
    expect((await archive()).code).toBe('WALLET_IN_USE');
    ok(await x.step(id, 'withdraw'));
    expect((await archive()).status).toBe(204);
    expect((await x.propose()).code).toBe('WALLET_NEEDED');
    expect((await x.link()).status).toBe(201);
  });
});

describe('real bitcoin', () => {
  it('can be watched but never paid from: refused in the code, and again in the database', async () => {
    const x = await open();
    const wallet = new OwnersWallet(mainnet);
    real.fund(wallet.address(0, 0), 5_000_000n);
    real.mine();
    const [coins, fees] = [await x.account('REAL', 'ASSET', 'BTC'), await x.account('REAL-FEES', 'EXPENSE', 'BTC')];
    const { id } = ok(await x.link({ network: 'mainnet', descriptor: wallet.descriptor, ledgerAccountId: coins, feeAccountId: fees }));
    expect(await x.refreshed(id)).toMatchObject({ confirmed: { amount: '0.05000000', currency: 'BTC' }, network: 'mainnet' });

    const person = await x.recipient(strangersAddress(mainnet), 'BTC');
    const pay = { currency: 'BTC', sourceAccountId: coins, destinationAccountId: fees, beneficiaryId: person };
    expect((await x.propose(pay)).code).toBe('LIVE_PAYMENTS_DISABLED');
    const { rows } = await w.admin.query(`select count(*)::int as n from transactions where provider = 'bitcoin-mainnet'`);
    expect(rows[0].n).toBe(0);

    // Even if every check in the code were gone, the database would still refuse to store one.
    const test = await x.prepared({ amount: '0.0003' });
    const approved = await x.approved({ amount: '0.0003' });
    const copy = `insert into bitcoin_payments (transaction_id, org_id, wallet_id, txid, psbt, recipient_address, amount, fee, virtual_size, change_amount)
      select $1, org_id, $2, repeat('c', 64), psbt, recipient_address, amount, fee, virtual_size, 0 from bitcoin_payments where transaction_id = $3`;
    await expect(w.admin.query(copy, [approved, id, test])).rejects.toThrow(/real bitcoin payments are switched off/);
    await expect(w.admin.query(copy, [approved, x.walletId, test])).rejects.toThrow(/differs from the approved one/);
  });

  it('never mixes with test coins: wrong kinds of address are refused', async () => {
    const x = await open([]);
    const add = (currency: string, accountNumber: string) => x.b.treasurer.post(`${x.b.url}/recipients`, { name: randomUUID(), country: 'ZA', currency, accountNumber });
    expect((await add('TBTC', strangersAddress(mainnet))).code).toBe('INVALID_ADDRESS');
    expect((await add('BTC', strangersAddress(signet))).code).toBe('INVALID_ADDRESS');
    expect((await add('ZAR', 'abcdefgh')).code).toBe('INVALID_ACCOUNT_NUMBER');
    expect((await add('TBTC', strangersAddress(signet).toUpperCase())).status).toBe(201);
    await expect(w.admin.query(`update bitcoin_wallets set network = 'mainnet' where id = $1`, [x.walletId]), 'a test wallet cannot become a real one').rejects.toThrow(
      /bitcoin_wallet_currency/,
    );
  });
});

describe('reading the network', () => {
  it('lists the networks, their sources, and what they say', async () => {
    const person = await w.person();
    const { networks } = ok(await person.get('/v1/bitcoin/networks'));
    expect(networks).toMatchObject([
      { id: 'mainnet', mode: 'live', currency: 'BTC', confirmations: 6, sources: ['real.example'] },
      { id: 'signet', mode: 'sandbox', currency: 'TBTC', confirmations: 2, sources: ['one.example', 'two.example'] },
    ]);
    b.down = true;
    const status = ok(await person.get('/v1/bitcoin/networks/signet/status'));
    expect(status).toMatchObject({ agree: false, feeRate: 1, sources: [{ height: net.height }, { height: null, feeRate: null }] });
    expect((await w.anonymous().get('/v1/bitcoin/networks/signet/status')).status).toBe(401);
  });

  it('looks up a transaction, and says so when there is none', async () => {
    const person = await w.person();
    const txid = net.fund(strangersAddress(), 12_345n);
    net.mine();
    const found = ok(await person.get(`/v1/bitcoin/networks/signet/transactions/${txid}`));
    expect(found).toMatchObject({ state: 'confirmed', confirmations: 1, needed: 2, outputs: [{ amount: { amount: '0.00012345', currency: 'TBTC' } }] });
    expect(ok(await person.get(`/v1/bitcoin/networks/signet/transactions/${'0'.repeat(64)}`)).state).toBe('absent');
    expect((await person.get('/v1/bitcoin/networks/signet/transactions/..%2F..%2Fblocks')).status).toBe(400);
  });

  it('is limited, because it asks others, and says plainly when a network is not connected', async () => {
    const limited = await World.start({ rateLimits: { general: 1000, signIn: 1000, outside: 2 }, bitcoinChains: new Map([['signet', new BitcoinChain(signet, [a])]]) });
    try {
      const person = await limited.person();
      const codes = [];
      for (let i = 0; i < 3; i++) codes.push((await person.get('/v1/bitcoin/networks/signet/status')).status);
      expect(codes).toEqual([200, 200, 429]);
      expect((await person.get(`/v1/bitcoin/networks/mainnet/transactions/${'0'.repeat(64)}`)).code).toBe('BITCOIN_NOT_CONFIGURED');
    } finally {
      await limited.stop();
    }
  });
});
