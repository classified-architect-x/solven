import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { BitcoinChain } from '../src/bitcoin/chain.js';
import { parseDescriptor } from '../src/bitcoin/descriptor.js';
import { BITCOIN_NETWORKS } from '../src/bitcoin/network.js';
import { BroadcastRefused, EsploraSource } from '../src/bitcoin/source.js';
import { ConfigError, loadConfig } from '../src/config.js';
import { FakeBitcoin, FakeSource, OwnersWallet, strangersAddress } from './support/bitcoin.js';

const { signet } = BITCOIN_NETWORKS;
const ID = 'a'.repeat(64);
const BLOCK = 'b'.repeat(64);

describe('reading an Esplora service', () => {
  let server: Server | undefined;
  afterEach(() => server?.close());
  const serve = async (listener: RequestListener) => {
    server = createServer(listener);
    await new Promise<void>((done) => server?.listen(0, '127.0.0.1', done));
    return new EsploraSource(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api`);
  };
  const answer = (status: number, body: string) => serve((_req, res) => res.writeHead(status).end(body));
  const tx = (status: object, over: object = {}) =>
    JSON.stringify({ txid: ID, fee: 141, status, vin: [{ txid: BLOCK, vout: 0 }], vout: [{ scriptpubkey: '0014', value: 5 }], ...over });

  it('reads a transaction as documented', async () => {
    const s = await answer(200, tx({ confirmed: true, block_height: 7, block_hash: BLOCK, block_time: 1 }));
    expect(await s.transaction(ID)).toMatchObject({
      fee: 141n,
      placement: { confirmed: true, height: 7, blockHash: BLOCK },
      outputs: [{ value: 5n, script: '0014', address: null }],
    });
  });
  it.each([
    ['text that is not JSON', '<html>busy</html>'],
    ['a confirmed transaction without its block', tx({ confirmed: true })],
    ['a negative amount', tx({ confirmed: false }, { vout: [{ scriptpubkey: '0014', value: -5 }] })],
    ['an amount that is not whole', tx({ confirmed: false }, { fee: 1.5 })],
    ['an amount too large to be exact', tx({ confirmed: false }, { fee: 2 ** 60 })],
    ['another transaction', tx({ confirmed: false }, { txid: BLOCK })],
  ])('does not believe %s', async (_what, body) => {
    await expect((await answer(200, body)).transaction(ID)).rejects.toThrow(/unusable/);
  });
  it('tells "there is no such transaction" from "I cannot say"', async () => {
    expect(await (await answer(404, 'Transaction not found')).transaction(ID)).toBeNull();
    server?.close();
    await expect((await answer(400, 'nonsense')).transaction(ID)).rejects.toThrow(/answered 400/);
  });
  it('tries again when a service is busy, then gives up', async () => {
    let calls = 0;
    const s = await serve((_req, res) => (++calls < 3 ? res.writeHead(429).end() : res.writeHead(200).end(tx({ confirmed: false }))));
    expect((await s.transaction(ID))?.placement.confirmed).toBe(false);
    expect(calls).toBe(3);
    calls = -100;
    await expect(s.transaction(ID)).rejects.toThrow(/answered 429/);
    expect(calls).toBe(-97);
  });
  it('never follows a redirect, and stops reading an endless answer', async () => {
    const s = await serve((req, res) => {
      if (req.url === '/elsewhere') res.writeHead(200).end(tx({ confirmed: false }));
      else if (req.url?.includes('/tx/')) res.writeHead(302, { location: '/elsewhere' }).end();
      else res.writeHead(200).end('x'.repeat(9 * 1024 * 1024));
    });
    await expect(s.transaction(ID)).rejects.toThrow(/could not be reached/);
    await expect(s.feeRates()).rejects.toThrow(/too large/);
  });
  it('sends a payment once only, and tells a refusal from silence', async () => {
    let calls = 0;
    const s = await serve((req, res) => {
      calls++;
      req.resume();
      res.writeHead(calls === 1 ? 400 : 503).end('sendrawtransaction RPC error: {"code":-26,"message":"min relay fee not met"}');
    });
    await expect(s.broadcast('00')).rejects.toThrow(BroadcastRefused);
    await expect(s.broadcast('00')).rejects.toThrow(/answered 503/);
    expect(calls).toBe(2);
  });
});

describe('several sources', () => {
  const setup = () => {
    const net = new FakeBitcoin();
    const [a, b] = [new FakeSource('a', net), new FakeSource('b', net)];
    const owner = new OwnersWallet();
    return { net, a, b, owner, chain: new BitcoinChain(signet, [a, b]), wallet: parseDescriptor(signet, owner.descriptor) };
  };
  it('call a payment confirmed only when all of them name the same block', async () => {
    const { net, a, b, chain } = setup();
    const txid = net.fund(strangersAddress(), 1_000n);
    expect((await chain.status(txid)).state).toBe('pending');
    net.mine(3);
    expect(await chain.status(txid)).toEqual({ state: 'confirmed', confirmations: 3, blockHeight: 1_001 });
    b.behind = 1;
    expect(await chain.status(txid)).toMatchObject({ state: 'confirmed', confirmations: 2 });
    b.behind = 3;
    expect((await chain.status(txid)).state).toBe('pending');
    b.behind = 0;
    const real = b.transaction.bind(b);
    b.transaction = async (id) => {
      const t = await real(id);
      return t && { ...t, placement: { ...t.placement, blockHash: BLOCK } };
    };
    expect((await chain.status(txid)).state).toBe('pending');
    a.down = true;
    await expect(chain.status(txid)).rejects.toMatchObject({ code: 'BITCOIN_UNAVAILABLE' });
  });
  it('call a payment absent only when none of them has it', async () => {
    const { net, b, chain } = setup();
    expect((await chain.status(ID)).state).toBe('absent');
    const txid = net.fund(strangersAddress(), 1_000n);
    b.transaction = async () => null;
    expect((await chain.status(txid)).state).toBe('pending');
  });
  it('take the lowest fee estimate, so that one wild figure cannot cost money', async () => {
    const { a, b, chain } = setup();
    b.feeRate = 1_999; // what a public service really answered while this was written
    expect(await chain.feeRate()).toBe(1_000n);
    a.feeRate = 3.2;
    expect(await chain.feeRate()).toBe(3_200n);
    a.feeRate = 0.1;
    expect(await chain.feeRate()).toBe(1_000n);
    a.down = true;
    b.down = true;
    await expect(chain.feeRate()).rejects.toMatchObject({ code: 'BITCOIN_UNAVAILABLE' });
  });
  it('find every coin of a wallet, past gaps, and stop after twenty unused addresses', async () => {
    const { net, b, owner, chain, wallet } = setup();
    for (const [c, i, value] of [
      [0, 0, 1_000n],
      [0, 19, 2_000n],
      [0, 38, 4_000n],
      [1, 5, 8_000n],
      [0, 59, 99_000n], // beyond the gap: wallets do not look there either
    ] as const)
      net.fund(owner.address(c, i), value);
    net.mine();
    net.fund(owner.address(0, 1), 500n);
    const scan = await chain.scan(wallet);
    expect(scan).toMatchObject({ confirmed: 15_000n, pending: 500n, nextReceive: 39, nextChange: 6, height: 1_001 });
    expect(scan.coins.map((x) => x.value).sort()).toEqual([1_000n, 2_000n, 4_000n, 500n, 8_000n]);
    expect(b.calls).toBe(0);
  });
  it('carry on with the other one when the first is silent', async () => {
    const { net, a, owner, chain, wallet } = setup();
    net.fund(owner.address(0, 0), 1_000n);
    net.mine();
    a.down = true;
    expect((await chain.scan(wallet)).confirmed).toBe(1_000n);
    expect(a.calls).toBeLessThan(10); // not asked again and again
  });
  it('refuse a source that lies about what a coin is worth', async () => {
    const { net, a, owner, chain, wallet } = setup();
    net.fund(owner.address(0, 0), 1_000n);
    net.mine();
    a.exaggerates = 10n;
    const scan = await chain.scan(wallet);
    await expect(chain.prove(scan.coins, scan.height)).rejects.toMatchObject({ code: 'BITCOIN_SOURCE_WRONG' });
  });
  it('report on each one separately', async () => {
    const { a, b, chain } = setup();
    expect((await chain.overview()).agree).toBe(true);
    b.behind = 1;
    expect((await chain.overview()).agree).toBe(true);
    b.behind = 2;
    expect((await chain.overview()).agree).toBe(false);
    b.down = true;
    const view = await chain.overview();
    expect([view.agree, view.sources.map((s) => s.tip?.height ?? null)]).toEqual([false, [a.chain.height, null]]);
  });
});

describe('configuration of sources', () => {
  const env = { SOLVEN_ENV: 'test', PUBLIC_ORIGIN: 'http://localhost:8400', DATABASE_URL: 'postgres://x', SOLVEN_KEYRING_FILE: '/k' };
  const load = (v: string) => loadConfig({ ...env, BITCOIN_SIGNET_SOURCES: v }).bitcoinSources.signet;
  it('is off unless asked for, and takes a list', () => {
    expect(loadConfig(env).bitcoinSources).toEqual({ mainnet: [], signet: [] });
    expect(load('https://a.example/api/, http://localhost:3000')).toEqual(['https://a.example/api', 'http://localhost:3000']);
  });
  it.each(['http://a.example/api', 'nonsense', 'https://user:pw@a.example', 'https://a.example/api,https://a.example/other', 'file:///etc/passwd'])('refuses %s', (v) =>
    expect(() => load(v)).toThrow(ConfigError),
  );
});
