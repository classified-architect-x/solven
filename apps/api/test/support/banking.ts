import { type Business, ok } from './business.js';
import type { Person, Reply } from './harness.js';

/** The day so many days ago, as YYYY-MM-DD. */
export const day = (ago: number) => new Date(Date.now() - ago * 86_400_000).toISOString().slice(0, 10);

/** A business at the moment its bank statements arrive. */
export class Banking {
  fees = '';
  sales = '';

  private constructor(readonly b: Business) {}

  static async open(b: Business): Promise<Banking> {
    const banking = new Banking(b);
    const account = async (code: string, type: string, currency = 'ZAR') =>
      ok(await b.owner.post(`${b.url}/accounts`, { code, name: code.toLowerCase(), type, currency })).id as string;
    banking.fees = await account('FEES', 'EXPENSE');
    banking.sales = await account('SALES', 'REVENUE');
    return banking;
  }

  url = (path = '', account = this.b.bank) => `${this.b.url}/accounts/${account}/statement${path}`;
  file = (text: string, over: Record<string, unknown> = {}) => ({ name: 'statement.csv', content: Buffer.from(text, 'utf8').toString('base64'), ...over });

  preview = (text: string, over: Record<string, unknown> = {}, account?: string): Promise<Reply> => this.b.treasurer.post(this.url('/preview', account), this.file(text, over));
  import = (text: string, over: Record<string, unknown> = {}, account?: string, by: Person = this.b.treasurer): Promise<Reply> =>
    by.post(this.url('/imports', account), this.file(text, over));
  detail = async (account?: string, by: Person = this.b.owner) => ok(await by.get(this.url('', account)));
  summary = async (account = this.b.bank) => ok(await this.b.owner.get(`${this.b.url}/statements`)).accounts.find((a: { id: string }) => a.id === account);

  match = (bankLineIds: string[], ledgerLineIds: string[], account?: string): Promise<Reply> =>
    this.b.treasurer.post(this.url('/matches', account), { bankLineIds, ledgerLineIds });
  record = (bankLineIds: string[], otherAccountId: string, over: Record<string, unknown> = {}): Promise<Reply> =>
    this.b.treasurer.post(this.url('/entries'), { bankLineIds, otherAccountId, ...over });

  /** Post an entry by hand, dated some days ago. */
  async entry(debit: string, credit: string, amount: string, ago: number, description = 'By hand'): Promise<string> {
    const lines = [
      { accountId: debit, direction: 'DEBIT', amount },
      { accountId: credit, direction: 'CREDIT', amount },
    ];
    return ok(await this.b.owner.post(`${this.b.url}/journal`, { description, happenedOn: day(ago), lines })).id;
  }

  /** As if the imports had been made some hours ago. */
  async age(hours = 2): Promise<void> {
    await this.b.world.admin.query(`update statements set imported_at = imported_at - make_interval(hours => $2) where org_id = $1`, [this.b.org, hours]);
  }
}
