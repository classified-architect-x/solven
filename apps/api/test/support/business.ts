import { randomUUID } from 'node:crypto';
import type { Person, Reply, World } from './harness.js';

/** A small company with people in separate roles, accounts, money and limits. */
export class Business {
  bank = '';
  savings = '';
  payables = '';
  capital = '';
  readonly url: string;

  private constructor(
    readonly world: World,
    readonly org: string,
    readonly owner: Person,
    readonly treasurer: Person,
    readonly approver: Person,
    readonly second: Person,
  ) {
    this.url = `/v1/organisations/${org}`;
  }

  static async open(world: World, options: { limits?: boolean; funds?: string } = {}): Promise<Business> {
    const owner = await world.person('Owner');
    owner.autoStepUp = true;
    const org = await world.organisation(owner, 'Thaba Traders');
    const people: Person[] = [];
    for (const role of ['treasurer', 'approver', 'approver']) {
      const p = await world.join(owner, org, role);
      p.autoStepUp = true;
      people.push(p);
    }
    const [treasurer, approver, second] = people as [Person, Person, Person];
    const b = new Business(world, org, owner, treasurer, approver, second);
    const account = async (code: string, type: string) => ok(await owner.post(`${b.url}/accounts`, { code, name: code.toLowerCase(), type, currency: 'ZAR' })).id as string;
    b.bank = await account('BANK', 'ASSET');
    b.savings = await account('SAVINGS', 'ASSET');
    b.payables = await account('PAYABLES', 'LIABILITY');
    b.capital = await account('CAPITAL', 'EQUITY');
    ok(await b.post(b.bank, b.capital, options.funds ?? '10000.00'));
    ok(await b.post(b.savings, b.payables, '5000.00')); // money owed to suppliers
    if (options.limits !== false) ok(await b.setLimits());
    return b;
  }

  post(debit: string, credit: string, amount: string, creditAmount = amount): Promise<Reply> {
    const lines = [
      { accountId: debit, direction: 'DEBIT', amount },
      { accountId: credit, direction: 'CREDIT', amount: creditAmount },
    ];
    return this.owner.post(`${this.url}/journal`, { description: 'Posted by hand', lines });
  }

  setLimits(over: Record<string, string> = {}): Promise<Reply> {
    return this.owner.put(`${this.url}/limits`, {
      currency: 'ZAR',
      perTransactionMax: '5000.00',
      dailyMax: '8000.00',
      autoApproveMax: '100.00',
      dualApprovalMin: '3000.00',
      ...over,
    });
  }

  /** The last four digits choose what the simulated bank does. */
  async recipient(ending = '1111'): Promise<string> {
    const name = `Supplier ${randomUUID().slice(0, 8)}`;
    return ok(await this.treasurer.post(`${this.url}/recipients`, { name, country: 'ZA', currency: 'ZAR', accountNumber: `6200${ending}` })).id;
  }

  propose(over: Record<string, unknown> = {}, key: string = randomUUID(), by: Person = this.treasurer): Promise<Reply> {
    const body = { kind: 'internal_transfer', sourceAccountId: this.bank, destinationAccountId: this.savings, amount: '500.00', currency: 'ZAR', reference: 'Test', ...over };
    return by.send('POST', `${this.url}/transactions`, body, { 'idempotency-key': key });
  }

  payment(beneficiaryId: string, amount = '500.00'): Promise<Reply> {
    return this.propose({ kind: 'external_payment', destinationAccountId: this.payables, beneficiaryId, amount });
  }

  act(id: string, action: string, by: Person, body?: unknown): Promise<Reply> {
    return by.post(`${this.url}/transactions/${id}/${action}`, body);
  }

  /** Take a proposal through whatever human steps it needs. */
  async approved(proposal: Promise<Reply>): Promise<string> {
    const { id, state } = ok(await proposal);
    if (state === 'UNDER_REVIEW') ok(await this.act(id, 'clear-review', this.approver, { reason: 'Expected in this test' }));
    if (state !== 'APPROVED') {
      const after = ok(await this.act(id, 'approve', this.approver, {}));
      if (after.state !== 'APPROVED') ok(await this.act(id, 'approve', this.second, {}));
    }
    return id;
  }

  detail = async (id: string) => ok(await this.owner.get(`${this.url}/transactions/${id}`));
  state = async (id: string): Promise<string> => (await this.detail(id)).state;

  async balances(): Promise<Record<string, { ledger: string; held: string; available: string }>> {
    const { accounts } = ok(await this.owner.get(`${this.url}/accounts`));
    return Object.fromEntries(accounts.map((a: any) => [a.code, { ledger: a.ledgerBalance.amount, held: a.held.amount, available: a.available.amount }]));
  }

  /** Debits minus credits over every line ever posted. Must always be zero. */
  async imbalance(): Promise<string> {
    const sql = `select coalesce(sum(case direction when 'DEBIT' then amount else -amount end), 0)::text as n from journal_lines where org_id = $1`;
    return (await this.world.admin.query(sql, [this.org])).rows[0].n;
  }

  async entriesFor(id: string): Promise<number> {
    return (await this.world.admin.query('select count(*)::int as n from journal_entries where transaction_id = $1', [id])).rows[0].n;
  }
}

export function ok(res: Reply): any {
  if (res.status >= 400) throw new Error(`${res.status} ${res.code}: ${res.body?.error?.message}`);
  return res.body;
}
