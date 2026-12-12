import { testCurrencyFor } from '@solven/core';
import { z } from 'zod';
import { askOutside, OutsideUnavailable, parseExactly } from '../outside.js';
import { describeLine, MAX_LINES } from '../statements/file.js';
import { unescaped } from '../statements/markup.js';
import { addDays, plainAmount } from '../statements/numbers.js';
import type { Statement, StatementLine } from '../statements/statement.js';
import { type Bank, type BankAccount, BankProblem, type BankReader } from './bank.js';

const NAME = 'The Investec test bank';
/** The test bank only. Real accounts are at another address, which SOLVEN does not contain. */
const SANDBOX = 'https://openapisandbox.investec.com';
const TIME_ZONE = 'Africa/Johannesburg';

const Text = z.string().max(500);
const Day = z.iso.date();
const Digits = z.string().regex(/^\d{1,15}$/); // numbers arrive as their own text
const Decimal = z.string().regex(/^-?\d{1,20}(?:\.\d{1,10})?$/);
const Token = z.object({ access_token: z.string().min(10).max(10_000), expires_in: Digits, scope: z.string().max(1_000).optional() });
const Accounts = z.object({
  data: z.object({
    accounts: z
      .array(
        z.object({ accountId: z.string().regex(/^[\w-]{1,30}$/), accountNumber: z.string().regex(/^[\w -]{4,40}$/), referenceName: Text.nullish(), productName: Text.nullish() }),
      )
      .max(500),
  }),
});
const Balance = z.object({ data: z.object({ accountId: Text, currency: z.string().regex(/^[A-Z]{3}$/) }) });
const Transactions = z.object({
  data: z.object({
    transactions: z
      .array(
        z.object({
          accountId: Text,
          type: z.enum(['CREDIT', 'DEBIT']),
          status: Text,
          description: Text.nullish(),
          postedOrder: Digits.nullish(),
          postingDate: Day.nullish(),
          amount: Decimal,
          runningBalance: Decimal.nullish(),
          uuid: Text.nullish(),
        }),
      )
      .max(MAX_LINES),
  }),
  meta: z.object({ totalPages: Digits.nullish() }).nullish(),
});

/** Renewed a little early, because it can run out while a question is on its way. */
const RENEW_BEFORE_MS = 60_000;
const ATTEMPTS_AFTER_MS = [500, 2_000];
/**
 * The bank filters by the day of purchase, although its documentation says the day of
 * posting. A card purchase can be posted weeks later, so a question must reach far back.
 */
const LOOK_BACK_DAYS = [120, 400];
/** More jumps than this in the running balance mean that the answer was misunderstood, not that a line is missing. */
const MOST_JUMPS = 0.05;

type Booked = StatementLine & { readonly order: number; readonly balanceAfter: bigint };

export const investec = (base = SANDBOX, retryAfterMs: readonly number[] = ATTEMPTS_AFTER_MS): Bank => ({
  id: 'investec',
  name: 'Investec test bank (South Africa)',
  mode: 'sandbox',
  help: 'https://developer.investec.com/api-reference/SA%20PB%20Account%20Information#description/sandbox',
  keys: [
    { id: 'clientId', label: 'client_id' },
    { id: 'clientSecret', label: 'client_secret' },
    { id: 'apiKey', label: 'x-api-key' },
  ],
  open: (keys) => new InvestecReader(base, keys, retryAfterMs),
});

class InvestecReader implements BankReader {
  readonly #base: string;
  readonly #keys: Readonly<Record<string, string>>;
  readonly #retryAfterMs: readonly number[];
  #token: { readonly value: string; readonly until: number; readonly canPay: boolean } | undefined;

  constructor(base: string, keys: Readonly<Record<string, string>>, retryAfterMs: readonly number[]) {
    this.#base = base;
    this.#keys = keys;
    this.#retryAfterMs = retryAfterMs;
  }

  async signIn(signal?: AbortSignal): Promise<{ canPay: boolean }> {
    this.#token = undefined;
    return { canPay: (await this.#signedIn(signal)).canPay };
  }

  async accounts(signal?: AbortSignal): Promise<BankAccount[]> {
    const { data } = await this.#get('/za/pb/v1/accounts', Accounts, signal);
    return data.accounts.map((a) => ({ id: a.accountId, number: a.accountNumber, name: describeLine(a.referenceName ?? undefined, a.productName ?? undefined) }));
  }

  async currency(accountId: string, signal?: AbortSignal): Promise<string> {
    const { data } = await this.#get(`/za/pb/v1/accounts/${encodeURIComponent(accountId)}/balance`, Balance, signal);
    if (data.accountId !== accountId) throw unusable('the balance of another account');
    return data.currency;
  }

  async statement(accountId: string, since: string, signal?: AbortSignal): Promise<Statement> {
    const account = (await this.accounts(signal)).find((a) => a.id === accountId);
    if (!account) throw new BankProblem('refused', `${NAME} no longer shows this account. The keys may have been changed.`);
    const today = new Date().toLocaleDateString('sv-SE', { timeZone: TIME_ZONE });
    let read = await this.#read(accountId, since, today, LOOK_BACK_DAYS[0] as number, signal);
    // A jump usually means that a line was posted very late. Looking further back finds it.
    if (read.jumps) read = await this.#read(accountId, since, today, LOOK_BACK_DAYS[1] as number, signal);
    const { booked, waiting, jumps } = read;
    if (jumps > Math.max(1, booked.length * MOST_JUMPS)) throw unusable('a running balance that does not follow from its amounts');
    const [first, last] = [booked[0], booked.at(-1)];
    const notes: string[] = [];
    if (waiting) notes.push(`${waiting === 1 ? 'One transaction' : `${waiting} transactions`} that the bank has not finished ${waiting === 1 ? 'was' : 'were'} left for later.`);
    if (jumps) notes.push(`The bank's running balance jumps ${jumps === 1 ? 'once' : `${jumps} times`}, so a transaction seems to be missing from what it sent.`);
    return {
      format: 'bank',
      account: account.number,
      currency: testCurrencyFor('ZAR')?.code,
      from: since,
      to: today,
      ...(first && last ? { opening: first.balanceAfter - first.amount, closing: { amount: last.balanceAfter, on: today } } : {}),
      checked: booked.length > 0 && jumps === 0,
      lines: booked.filter((l) => l.amount !== 0n).map(({ order: _, ...line }) => line),
      notes,
    };
  }

  /** Ask for what was booked since a day. `lookBack` covers purchases made earlier and posted since. */
  async #read(accountId: string, since: string, today: string, lookBack: number, signal?: AbortSignal): Promise<{ booked: Booked[]; waiting: number; jumps: number }> {
    const range = `fromDate=${addDays(since, -lookBack)}&toDate=${today}`;
    const { data, meta } = await this.#get(`/za/pb/v1/accounts/${encodeURIComponent(accountId)}/transactions?${range}`, Transactions, signal);
    if (Number(meta?.totalPages ?? 1) > 1) throw unusable('its answer in several pages, which SOLVEN cannot read yet');
    const booked: Booked[] = [];
    let waiting = 0;
    for (const t of data.transactions) {
      if (t.accountId !== accountId) throw unusable('transactions of another account');
      const order = Number(t.postedOrder ?? 0);
      // The bank's own advice: a transaction without a posting order is not settled yet. One
      // made in the weekend is already dated on the next working day.
      if (t.status !== 'POSTED' || order === 0 || !t.postingDate || t.postingDate > today) {
        waiting++;
        continue;
      }
      if (t.postingDate < since) continue;
      const [amount, balanceAfter] = [plainAmount(t.amount, 2), plainAmount(t.runningBalance ?? undefined, 2)];
      if (amount === null || amount < 0n || balanceAfter === null) throw unusable('an amount that cannot be read');
      booked.push({
        date: t.postingDate,
        amount: t.type === 'CREDIT' ? amount : -amount,
        description: describeLine(unescaped(t.description ?? '')), // it sends SIMON&apos;S
        bankId: t.uuid || undefined,
        balanceAfter,
        order,
      });
    }
    booked.sort((a, b) => a.order - b.order);
    if (booked.some((l, i) => i > 0 && (booked[i - 1] as Booked).date > l.date)) throw unusable('transactions whose order and days contradict each other');
    const jumps = booked.filter((l, i) => i > 0 && (booked[i - 1] as Booked).balanceAfter + l.amount !== l.balanceAfter).length;
    return { booked, waiting, jumps };
  }

  async #signedIn(signal?: AbortSignal) {
    if (this.#token && this.#token.until > Date.now()) return this.#token;
    const { clientId = '', clientSecret = '', apiKey = '' } = this.#keys;
    const answer = await this.#ask(
      '/identity/v2/oauth2/token',
      {
        method: 'POST',
        headers: {
          authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
          'x-api-key': apiKey,
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: 'grant_type=client_credentials',
      },
      signal,
    );
    const { access_token, expires_in, scope = '' } = understood(Token, answer);
    this.#token = { value: access_token, until: Date.now() + Number(expires_in) * 1_000 - RENEW_BEFORE_MS, canPay: /payment|transfer/i.test(scope) };
    return this.#token;
  }

  /** Every question about accounts goes through here, and it can only read. */
  async #get<S extends z.ZodType>(path: string, schema: S, signal?: AbortSignal): Promise<z.infer<S>> {
    const ask = async () => {
      const { value } = await this.#signedIn(signal);
      return this.#ask(path, { method: 'GET', headers: { authorization: `Bearer ${value}`, accept: 'application/json' } }, signal);
    };
    try {
      return understood(schema, await ask());
    } catch (err) {
      // The bank may end a session early. Sign in once more before believing that the keys are wrong.
      if (!(err instanceof BankProblem) || err.kind !== 'refused' || !this.#token) throw err;
      this.#token = undefined;
      return understood(schema, await ask());
    }
  }

  async #ask(path: string, init: RequestInit, signal?: AbortSignal): Promise<string> {
    for (let attempt = 0; ; attempt++) {
      const wait = this.#retryAfterMs[attempt];
      try {
        const { status, text } = await askOutside(`${this.#base}${path}`, init, { name: NAME, timeoutMs: 20_000, signal });
        if (status === 200) return text;
        if (status === 401 || status === 403) throw new BankProblem('refused', `${NAME} does not accept these keys.`);
        if (status >= 400 && status < 500 && status !== 429) throw new BankProblem('refused', `${NAME} refused the question (${status}).`);
        throw new OutsideUnavailable(`${NAME} answered with an error (${status})`);
      } catch (err) {
        if (!(err instanceof OutsideUnavailable)) throw err;
        if (wait === undefined || signal?.aborted) throw new BankProblem('unreachable', `${err.message}.`);
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
    }
  }
}

const unusable = (what: string) => new BankProblem('unusable', `${NAME} sent ${what}, so nothing was kept.`);

function understood<S extends z.ZodType>(schema: S, text: string): z.infer<S> {
  let value: unknown;
  try {
    value = parseExactly(text);
  } catch {
    throw unusable('something that is not an answer');
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw unusable('an answer in a form that SOLVEN does not know');
  return parsed.data;
}
