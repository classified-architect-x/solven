import { readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { BankReader } from '../src/banks/bank.js';
import { askOutside, parseExactly } from '../src/outside.js';
import { ImitationBank, KEYS, MAIN, SAVINGS } from './support/bank.js';
import { day } from './support/banking.js';

let bank: ImitationBank;
beforeAll(async () => {
  bank = await ImitationBank.start();
});
afterAll(() => bank.stop());
beforeEach(() => bank.reset());

const reader = (keys: Record<string, string> = KEYS, retry?: readonly number[]): BankReader => bank.bank(retry).open(keys);
const read = (since = day(60), keys?: Record<string, string>) => reader(keys).statement(MAIN, since);
const brief = (lines: readonly { date: string; amount: bigint; description: string }[]) => lines.map((l) => `${l.date} ${l.amount} ${l.description}`);

describe('reading the Investec test bank', () => {
  it('reads accounts, and booked transactions with exact amounts in test money', async () => {
    bank.move(day(9), -23_729, 'SIMON&apos;S FUEL').move(day(8), 1_005, 'REFUND').move(day(3), -98_700, 'SHOP');
    expect(await reader().accounts()).toEqual([
      { id: MAIN, number: '10099887766', name: 'Everyday · Private Bank Account' },
      { id: SAVINGS, number: '10099880000', name: 'Rainy days · PrimeSaver' },
    ]);
    const s = await read();
    expect(s).toMatchObject({
      format: 'bank',
      account: '10099887766',
      currency: 'TZAR',
      from: day(60),
      opening: 1_000_000n,
      closing: { amount: 878_576n },
      checked: true,
      notes: [],
    });
    expect(brief(s.lines)).toEqual([`${day(9)} -23729 SIMON'S FUEL`, `${day(8)} 1005 REFUND`, `${day(3)} -98700 SHOP`]);
    expect((await reader().statement(SAVINGS, day(60))).lines).toEqual([]);
  });

  it('leaves for later what the bank has not finished, and drops movements of nothing', async () => {
    bank
      .move(day(5), -1_000, 'done')
      .move(day(4), 0, 'balance enquiry')
      .move(null, -5_000, 'pending')
      .move(day(2), -700, 'no order yet', { order: 0 })
      .move(day(-2), -300, 'posted on monday', { purchased: day(0) });
    const s = await read();
    expect(brief(s.lines)).toEqual([`${day(5)} -1000 done`]);
    expect(s).toMatchObject({ checked: true, closing: { amount: 999_000n }, notes: ['3 transactions that the bank has not finished were left for later.'] });
    // What counts is the bank's own word for it, even when the rest looks finished.
    bank.reset();
    bank.move(day(5), -1_000, 'done').move(day(4), -5_000, 'reserved', { status: 'PENDING' });
    expect((await read()).lines).toHaveLength(1);
  });

  it('begins on the day it was asked for, with the balance of that day', async () => {
    bank.move(day(31), -1_000, 'before').move(day(30), -200, 'first').move(day(3), -30, 'last');
    const s = await read(day(30));
    expect(s.lines.map((l) => l.description)).toEqual(['first', 'last']);
    expect(s).toMatchObject({ from: day(30), opening: 999_000n, closing: { amount: 998_770n } });
  });

  it('finds a purchase that was posted long after it was made', async () => {
    // The bank leaves it out of a range that begins after the day of purchase.
    bank
      .move(day(12), -1_000, 'a')
      .move(day(11), -7_450, 'bought long ago', { purchased: day(200) })
      .move(day(10), -6_200, 'b');
    const s = await read(day(30));
    expect(bank.ranges).toHaveLength(2);
    expect(bank.ranges[0]?.slice(0, 10)).toBe(day(150));
    expect(s).toMatchObject({ checked: true, lines: [{}, { description: 'bought long ago' }, {}] });
    bank.ranges.length = 0;
    bank.movements.splice(1, 1);
    await read(day(30));
    expect(bank.ranges).toHaveLength(1);
  });

  it('says so when a transaction is missing, and refuses an answer that makes no sense', async () => {
    for (let i = 0; i < 30; i++) bank.move(day(40 - i), -100 - i, `line ${i}`);
    bank.movements[7] = { ...(bank.movements[7] as (typeof bank.movements)[0]), purchased: day(900) };
    const s = await read(day(50));
    expect(s).toMatchObject({ checked: false, notes: [expect.stringMatching(/jumps once, so a transaction seems to be missing/)] });
    // Opening and closing still come from the bank, so the difference shows in the totals.
    expect((s.opening as bigint) + s.lines.reduce((t, l) => t + l.amount, 0n) - (s.closing?.amount as bigint)).toBe(107n);
    for (const i of [3, 12, 20]) bank.movements[i] = { ...(bank.movements[i] as (typeof bank.movements)[0]), purchased: day(900) };
    await expect(read(day(50))).rejects.toMatchObject({ kind: 'unusable', message: expect.stringMatching(/running balance/) });
  });

  it('signs in once, again when the session ends, and not endlessly with wrong keys', async () => {
    bank.move(day(5), -1_000, 'a');
    const r = reader();
    await r.statement(MAIN, day(30));
    await r.statement(MAIN, day(30));
    expect(bank.signIns()).toBe(1);
    bank.endSessions();
    await r.statement(MAIN, day(30));
    expect(bank.signIns()).toBe(2);
    bank.expiresIn = 30; // over before the next question, with some room to spare
    bank.endSessions();
    await r.accounts();
    await r.accounts();
    expect(bank.signIns()).toBe(4);

    bank.asked.length = 0;
    await expect(read(day(30), { ...KEYS, clientSecret: 'wrong' })).rejects.toMatchObject({ kind: 'refused', message: expect.stringMatching(/does not accept these keys/) });
    expect(bank.signIns()).toBe(1);
    bank.instead = (path) => (path.endsWith('/accounts') ? { status: 401 } : undefined);
    await expect(reader().accounts()).rejects.toMatchObject({ kind: 'refused' });
    expect(bank.signIns()).toBe(3);
  });

  it('notices when the keys would also allow payments', async () => {
    expect(await reader().signIn()).toEqual({ canPay: false });
    bank.scope = 'accounts balances beneficiarypayments transactions';
    expect(await reader().signIn()).toEqual({ canPay: true });
    bank.scope = 'accounts transfers';
    expect(await reader().signIn()).toEqual({ canPay: true });
  });

  it('only ever reads', async () => {
    bank.move(day(5), -1_000, 'a');
    const r = reader();
    await r.signIn();
    await r.accounts();
    await r.currency(MAIN);
    await r.statement(MAIN, day(30));
    const posts = bank.asked.filter((a) => !a.startsWith('GET '));
    expect(new Set(posts)).toEqual(new Set(['POST /identity/v2/oauth2/token']));
    // Nothing that could pay, and no way to a real bank account, exists in the code at all.
    const code = readdirSync(new URL('../src/banks/', import.meta.url))
      .map((f) => readFileSync(new URL(`../src/banks/${f}`, import.meta.url), 'utf8'))
      .join('\n');
    expect(code).not.toMatch(/paymultiple|transfermultiple|beneficiaries|openapi\.investec/i);
    expect(code.match(/method: '\w+'/g)?.sort()).toEqual(["method: 'GET'", "method: 'POST'"]);
    expect(code).toContain('https://openapisandbox.investec.com');
  });

  it('tries again when the bank stumbles, and not when it refuses', async () => {
    let left = 2;
    bank.instead = (path) => (path.endsWith('/accounts') && left-- > 0 ? { status: left ? 500 : 429 } : undefined);
    expect(await reader().accounts()).toHaveLength(2);
    bank.instead = () => ({ status: 503 });
    bank.asked.length = 0;
    await expect(reader().accounts()).rejects.toMatchObject({ kind: 'unreachable', message: expect.stringMatching(/503/) });
    expect(bank.asked).toHaveLength(3);
    bank.instead = undefined;
    bank.asked.length = 0;
    await expect(reader().currency('99')).rejects.toMatchObject({ kind: 'refused' });
    expect(bank.asked.filter((a) => a.includes('/99/')).length).toBeLessThanOrEqual(2);
    const gone = await ImitationBank.start();
    await gone.stop();
    await expect(gone.bank([0]).open(KEYS).accounts()).rejects.toMatchObject({ kind: 'unreachable', message: 'The Investec test bank could not be reached.' });
  });

  it('never follows the bank somewhere else with the keys', async () => {
    const seen: unknown[] = [];
    const other = createServer((req, res) => {
      seen.push(req.headers);
      res.end('{}');
    });
    await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve));
    const location = `http://127.0.0.1:${(other.address() as AddressInfo).port}/`;
    for (const status of [302, 307, 308]) {
      bank.instead = () => ({ status, location });
      await expect(reader(KEYS, []).signIn()).rejects.toMatchObject({ kind: 'unreachable' });
    }
    expect(seen).toEqual([]);
    await new Promise((resolve) => other.close(resolve));
  });

  it('keeps nothing from an answer it cannot trust', async () => {
    const row = (over: Record<string, unknown> = {}) => ({
      accountId: MAIN,
      type: 'DEBIT',
      status: 'POSTED',
      description: 'x',
      postedOrder: 5,
      postingDate: day(5),
      amount: 1,
      runningBalance: 9,
      uuid: 'u',
      ...over,
    });
    const answer = (value: unknown) => {
      bank.instead = (path) => (path.endsWith('/transactions') ? { body: typeof value === 'string' ? value : JSON.stringify(value) } : undefined);
      return expect(read()).rejects.toMatchObject({ kind: 'unusable' });
    };
    await answer('<html>maintenance</html>');
    await answer({ data: {} });
    await answer({ data: { transactions: [row({ accountId: SAVINGS })] } });
    await answer({ data: { transactions: [row({ amount: -1 })] } });
    await answer({ data: { transactions: [row({ amount: 1.005 })] } });
    await answer({ data: { transactions: [row({ amount: '1,00' })] } });
    await answer({ data: { transactions: [row({ type: 'OTHER' })] } });
    await answer({ data: { transactions: [row({ postingDate: '2026-02-30' })] } });
    await answer({ data: { transactions: [row({ runningBalance: null })] } });
    await answer({ data: { transactions: [row(), row({ postedOrder: 6, postingDate: day(9) })] } });
    await answer({ data: { transactions: [row()] }, meta: { totalPages: 2 } });
    bank.instead = (path) => (path.endsWith('/balance') ? { body: JSON.stringify({ data: { accountId: SAVINGS, currency: 'ZAR' } }) } : undefined);
    await expect(reader().currency(MAIN)).rejects.toMatchObject({ kind: 'unusable' });
    bank.instead = (path) => (path.endsWith('/accounts') ? { body: JSON.stringify({ data: { accounts: [] } }) } : undefined);
    await expect(read()).rejects.toMatchObject({ kind: 'refused', message: expect.stringMatching(/no longer shows this account/) });
    bank.instead = (path) => (path.endsWith('/accounts') ? { body: 'x'.repeat(9 * 1024 * 1024) } : undefined);
    await expect(reader(KEYS, []).accounts()).rejects.toMatchObject({ kind: 'unreachable', message: expect.stringMatching(/too large/) });
  });

  it('hangs up on an answer that never ends', async () => {
    const endless = createServer((_req, res) => {
      const more = setInterval(() => res.write('x'.repeat(100_000)), 1);
      res.on('close', () => clearInterval(more));
    });
    await new Promise<void>((resolve) => endless.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(endless.address() as AddressInfo).port}/`;
    await expect(askOutside(url, {}, { name: 'It', maxBytes: 1_000_000, timeoutMs: 5_000 })).rejects.toThrow('It sent an answer that is too large');
    endless.closeAllConnections();
    await new Promise((resolve) => endless.close(resolve));
  });

  it('keeps numbers exactly as they were sent', () => {
    expect(parseExactly('{"a":0.1,"b":12345678901234567.89,"c":[1e3,-0],"d":"x"}')).toEqual({ a: '0.1', b: '12345678901234567.89', c: ['1e3', '-0'], d: 'x' });
  });
});
