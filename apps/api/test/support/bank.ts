import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Bank } from '../../src/banks/bank.js';
import { investec } from '../../src/banks/investec.js';

export const KEYS = { clientId: 'practice-client-0001', clientSecret: 'practice-secret-0002', apiKey: 'practice-api-key-0003' };
export const MAIN = '1000000000000000000000001';
export const SAVINGS = '1000000000000000000000002';

interface Movement {
  readonly purchased: string;
  readonly posted: string | null;
  readonly cents: number;
  readonly text: string;
  readonly order: number;
  readonly status: string;
}

/**
 * An imitation of the Investec test bank, with the habits of the real one: it filters
 * by the day of purchase, dates weekend purchases on the next working day, and gives
 * transactions that are not settled yet a posting order of 0.
 */
export class ImitationBank {
  readonly #server: Server;
  url = '';
  opening = 1_000_000;
  movements: Movement[] = [];
  /** Method and path of every request, without its range. */
  readonly asked: string[] = [];
  readonly ranges: string[] = [];
  scope = 'accounts balances transactions';
  expiresIn = 1799;
  currency = 'ZAR';
  /** Answer something else instead: by path, or for everything. */
  instead: ((path: string) => { status?: number; body?: string; location?: string; wait?: number } | undefined) | undefined;
  #tokens = 0;
  #valid = new Set<string>();

  private constructor(server: Server) {
    this.#server = server;
  }

  static async start(): Promise<ImitationBank> {
    let bank: ImitationBank;
    const server = createServer((req, res) => {
      void bank.#answer(req).then(({ status = 200, body = '', location, wait = 0 }) =>
        setTimeout(() => {
          res.writeHead(status, { 'content-type': 'application/json', ...(location ? { location } : {}) });
          res.end(body);
        }, wait),
      );
    });
    bank = new ImitationBank(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    bank.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return bank;
  }

  stop = () =>
    new Promise<void>((resolve) => {
      this.#server.closeAllConnections();
      this.#server.close(() => resolve());
    });

  /** The bank as SOLVEN sees it, with no waiting between attempts. */
  bank = (retryAfterMs: readonly number[] = [0, 0]): Bank => investec(this.url, retryAfterMs);
  signIns = () => this.asked.filter((a) => a.endsWith('/oauth2/token')).length;
  endSessions = () => this.#valid.clear();

  reset(): void {
    Object.assign(this, { opening: 1_000_000, movements: [], scope: 'accounts balances transactions', expiresIn: 1799, currency: 'ZAR', instead: undefined });
    this.asked.length = 0;
    this.ranges.length = 0;
  }

  /** Money in is plus. `posted: null`: not settled yet. */
  move(posted: string | null, cents: number, text: string, over: Partial<Movement> = {}): this {
    const order = posted ? Math.max(100, ...this.movements.map((m) => m.order)) + 1 : 0;
    this.movements.push({ purchased: posted ?? new Date().toISOString().slice(0, 10), posted, cents, text, order, status: posted ? 'POSTED' : 'PENDING', ...over });
    return this;
  }

  async #answer(req: IncomingMessage): Promise<{ status?: number; body?: string; location?: string; wait?: number }> {
    let sent = '';
    for await (const chunk of req) sent += chunk;
    const url = new URL(req.url ?? '/', this.url);
    this.asked.push(`${req.method} ${url.pathname}`);
    const special = this.instead?.(url.pathname);
    if (special) return special;
    const say = (value: unknown) => ({ body: JSON.stringify(value) });
    if (url.pathname === '/identity/v2/oauth2/token') {
      const basic = `Basic ${Buffer.from(`${KEYS.clientId}:${KEYS.clientSecret}`).toString('base64')}`;
      if (req.headers.authorization !== basic || req.headers['x-api-key'] !== KEYS.apiKey || sent !== 'grant_type=client_credentials') return { status: 401 };
      const token = `practice-token-${++this.#tokens}`;
      this.#valid.add(token);
      return say({ access_token: token, token_type: 'Bearer', expires_in: this.expiresIn, scope: this.scope });
    }
    if (!this.#valid.has((req.headers.authorization ?? '').replace('Bearer ', ''))) return { status: 401 };
    if (url.pathname === '/za/pb/v1/accounts')
      return say({
        data: {
          accounts: [
            { accountId: MAIN, accountNumber: '10099887766', accountName: 'P Owner', referenceName: 'Everyday', productName: 'Private Bank Account', kycCompliant: true },
            { accountId: SAVINGS, accountNumber: '10099880000', accountName: 'P Owner', referenceName: 'Rainy days', productName: 'PrimeSaver', kycCompliant: true },
          ],
        },
        meta: { totalPages: 1 },
      });
    const [, id = '', what] = /^\/za\/pb\/v1\/accounts\/(\d+)\/(\w+)$/.exec(url.pathname) ?? [];
    if (id !== MAIN && id !== SAVINGS) return { status: 400, body: 'The specified account is invalid.' };
    if (what === 'balance') return say({ data: { accountId: id, currentBalance: 1, currency: this.currency } });
    const [from, to] = [url.searchParams.get('fromDate') ?? '', url.searchParams.get('toDate') ?? ''];
    this.ranges.push(`${from}..${to}`);
    let balance = this.opening;
    const rows = (id === MAIN ? this.movements : []).map((m) => {
      if (m.order) balance += m.cents;
      const amounts = `"amount":${cents(Math.abs(m.cents))},"runningBalance":${m.order ? cents(balance) : 0}`;
      const uuid = m.order ? `${id.slice(-5)}${(m.posted ?? '').replaceAll('-', '')}${m.order}` : '';
      const rest = {
        accountId: id,
        type: m.cents < 0 ? 'DEBIT' : 'CREDIT',
        transactionType: null,
        status: m.status,
        description: m.text,
        postedOrder: m.order,
        postingDate: m.posted,
        uuid,
      };
      return { purchased: m.purchased, text: `{${amounts},${JSON.stringify(rest).slice(1)}` };
    });
    const shown = rows.filter((r) => r.purchased >= from && r.purchased <= to).map((r) => r.text);
    return { body: `{"data":{"transactions":[${shown.join(',')}]},"links":{"self":"x"},"meta":{"totalPages":1}}` };
  }
}

/** The way the bank writes amounts: as a bare number, without zeros at the end. */
const cents = (n: number) =>
  `${n < 0 ? '-' : ''}${Math.trunc(Math.abs(n) / 100)}.${String(Math.abs(n) % 100).padStart(2, '0')}`.replace(/\.?0+$/, (z) => (z.startsWith('.') ? '' : z.replace(/0+$/, '')));
