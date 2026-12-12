import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { ImitationBank, KEYS, MAIN, SAVINGS } from './support/bank.js';
import { Banking, day } from './support/banking.js';
import { Business, ok } from './support/business.js';
import { type Person, type Reply, World } from './support/harness.js';
import { csv } from './support/statements.js';

let bank: ImitationBank;
let world: World;
beforeAll(async () => {
  bank = await ImitationBank.start();
  world = await World.start({ banks: [bank.bank()] });
});
afterAll(async () => {
  await world.stop();
  await bank.stop();
});
beforeEach(() => bank.reset());

/** A business with a ledger account in test rand, and an open connection to the imitation bank. */
class Connected {
  account = '';
  charges = '';
  id = '';
  feed = '';
  constructor(readonly s: Banking) {}

  static async open(options: { link?: boolean } = {}): Promise<Connected> {
    const c = new Connected(await Banking.open(await Business.open(world)));
    c.account = await c.ledgerAccount('TEST', 'ASSET');
    c.charges = await c.ledgerAccount('TESTFEES', 'EXPENSE');
    c.id = ok(await c.connect()).id;
    if (options.link !== false) c.feed = ok(await c.link()).id;
    return c;
  }
  get owner(): Person {
    return this.s.b.owner;
  }
  get url() {
    return `${this.s.b.url}/bank-connections`;
  }
  ledgerAccount = async (code: string, type: string, currency = 'TZAR') =>
    ok(await this.owner.post(`${this.s.b.url}/accounts`, { code, name: code.toLowerCase(), type, currency })).id as string;
  connect = (over: Record<string, unknown> = {}): Promise<Reply> => this.owner.post(this.url, { bank: 'investec', name: 'Practice bank', keys: KEYS, ...over });
  link = (over: Record<string, unknown> = {}): Promise<Reply> =>
    this.owner.post(`${this.url}/${this.id}/feeds`, { bankAccountId: MAIN, ledgerAccountId: this.account, startsOn: day(60), ...over });
  read = async (by: Person = this.s.b.treasurer) => ok(await by.post(`${this.url}/${this.id}/feeds/${this.feed}/read`));
  detail = () => this.s.detail(this.account);
  list = async () => ok(await this.owner.get(this.url)).connections;
  state = async () => (await this.list())[0]?.feeds[0];
  /** As if the next automatic reading were due now. */
  due = () => world.admin.query('update bank_feeds set next_read_at = now() where id = $1', [this.feed]);
  alerts = async () =>
    ok(await this.owner.get(`${this.s.b.url}/alerts`))
      .alerts.filter((a: any) => a.kind.startsWith('bank_feed'))
      .map((a: any) => [a.kind, a.message, a.link]);
}

async function asApi(org: string, sql: string, values: unknown[]): Promise<string> {
  const client = new pg.Client({ connectionString: inject('appUrl') });
  await client.connect();
  try {
    await client.query('begin');
    await client.query(`select set_config('app.org_id', $1, true)`, [org]);
    await client.query(sql, values);
    await client.query('rollback');
    return 'allowed';
  } catch (err) {
    return (err as pg.DatabaseError).constraint ?? (err as Error).message;
  } finally {
    await client.end();
  }
}

describe('connecting a bank', () => {
  it('keeps only keys that work, encrypted, and never shows them again', async () => {
    const c = await Connected.open({ link: false });
    expect(await c.connect({ name: 'Second', keys: { ...KEYS, apiKey: 'wrong-key-0009' } })).toMatchObject({ status: 422, code: 'BANK_REFUSED' });
    expect((await c.connect({ name: 'Second', keys: { clientId: 'only-one' } })).code).toBe('KEYS_INCOMPLETE');
    expect((await c.connect({ name: 'Second', keys: { ...KEYS, more: 'x' } })).code).toBe('KEYS_INCOMPLETE');
    expect((await c.connect({ bank: 'unknown' })).status).toBe(404);
    expect((await c.connect()).code).toBe('NAME_IN_USE');
    expect(await c.list()).toMatchObject([{ name: 'Practice bank', bankName: 'Investec test bank (South Africa)', mode: 'sandbox', canPay: false, keysErased: false, feeds: [] }]);

    const stored: string[] = [];
    for (const table of ['encrypted_credentials', 'bank_connections', 'audit_events', 'security_events'])
      stored.push(JSON.stringify((await world.admin.query(`select * from ${table} where org_id = $1`, [c.s.b.org])).rows));
    const everywhere = stored.join('') + world.logs.join('') + JSON.stringify(await c.list());
    for (const key of [...Object.values(KEYS), 'wrong-key-0009', 'practice-token']) expect(everywhere).not.toContain(key);
    expect((await world.admin.query(`select count(*)::int as n from encrypted_credentials where org_id = $1`, [c.s.b.org])).rows[0].n).toBe(1);
  });

  it('warns when the keys could also pay, and takes better ones', async () => {
    bank.scope = 'accounts balances transactions transfers beneficiarypayments';
    const c = await Connected.open();
    expect((await c.list())[0]).toMatchObject({ canPay: true });
    bank.scope = 'accounts balances transactions';
    const put = (keys: unknown) => c.owner.put(`${c.url}/${c.id}/keys`, { keys });
    expect((await put({ ...KEYS, clientId: 'wrong' })).code).toBe('BANK_REFUSED');
    expect((await c.list())[0]).toMatchObject({ canPay: true });
    expect(ok(await put(KEYS))).toEqual({ canPay: false });
    expect((await c.list())[0]).toMatchObject({ canPay: false });
  });

  it('shows the accounts at the bank by their last digits only', async () => {
    const c = await Connected.open();
    const { accounts } = ok(await c.owner.get(`${c.url}/${c.id}/accounts`));
    expect(accounts).toEqual([
      { id: MAIN, name: 'Everyday · Private Bank Account', ending: '...7766', readInto: 'test' },
      { id: SAVINGS, name: 'Rainy days · PrimeSaver', ending: '...0000', readInto: null },
    ]);
    bank.instead = () => ({ status: 503 });
    expect(await c.owner.get(`${c.url}/${c.id}/accounts`)).toMatchObject({ status: 503, code: 'BANK_UNAVAILABLE' });
  });

  it('keeps test money apart from real money', async () => {
    const c = await Connected.open({ link: false });
    expect(await c.link({ ledgerAccountId: c.s.b.bank })).toMatchObject({ status: 422, code: 'ACCOUNT_DOES_NOT_FIT' });
    expect((await c.link({ ledgerAccountId: c.charges })).code).toBe('ACCOUNT_DOES_NOT_FIT');
    expect((await c.link({ ledgerAccountId: c.id })).status).toBe(404);
    expect((await c.link({ bankAccountId: 'other' })).status).toBe(404);
    expect((await c.link({ startsOn: day(400) })).code).toBe('BAD_START');
    expect((await c.link({ startsOn: day(-2) })).code).toBe('BAD_START');
    bank.currency = 'USD';
    expect((await c.link()).code).toBe('CURRENCY_NOT_SUPPORTED');
    bank.currency = 'ZAR';
    ok(await c.link());
    expect((await c.link({ bankAccountId: SAVINGS })).code).toBe('ACCOUNT_IN_USE');
    expect((await c.link({ ledgerAccountId: await c.ledgerAccount('TEST2', 'ASSET') })).code).toBe('ACCOUNT_IN_USE');
    // The ledger refuses an entry between the two kinds of money.
    const lines = [
      { accountId: c.account, direction: 'DEBIT', amount: '1.00' },
      { accountId: c.s.b.capital, direction: 'CREDIT', amount: '1.00' },
    ];
    expect((await c.owner.post(`${c.s.b.url}/journal`, { description: 'mix', lines })).code).toBe('UNBALANCED_ENTRY');
    const feed = (currency: string, ledger: string) =>
      asApi(
        c.s.b.org,
        `insert into bank_feeds (id, org_id, connection_id, ledger_account_id, currency, bank_account_id, bank_account_name, starts_on, created_by) values (gen_random_uuid(), $1, $2, $3, $4, 'x', 'x', current_date, $5)`,
        [c.s.b.org, c.id, ledger, currency, c.owner.id],
      );
    expect(await feed('ZAR', c.s.b.bank)).toBe('bank_feeds_currency_check');
    expect(await feed('TZAR', c.s.b.bank)).toMatch(/fkey/);
    expect(await asApi(c.s.b.org, `update bank_connections set mode = 'live'`, [])).toMatch(/permission denied/);
    await expect(world.admin.query(`update bank_connections set mode = 'live' where id = $1`, [c.id])).rejects.toThrow(/mode_check/);
  });
});

describe('reading from the bank', () => {
  it('brings in what is new, posts nothing, and compares it with the ledger', async () => {
    const c = await Connected.open();
    bank.move(day(9), -50_000, 'RENT').move(day(8), -1_250, 'BANK CHARGES');
    const before = await c.s.b.balances();
    expect(await c.read()).toMatchObject({ outcome: 'kept', added: 2, matched: 0, notes: [] });
    expect(await c.s.b.balances()).toEqual(before);
    expect(await c.detail()).toMatchObject({
      account: { bankAccount: '7766', currency: 'TZAR' },
      covered: { from: day(60), to: day(0) },
      bankBalance: { amount: { amount: '9487.50', currency: 'TZAR' }, on: day(0) },
      gap: { amount: '0.00' },
      bank: { total: 3, lines: [{ opening: true, amount: { amount: '10000.00' } }, { description: 'RENT' }, { description: 'BANK CHARGES' }] },
      imports: [{ format: 'bank', fileName: 'Read from the bank', checked: true, added: 2 }],
    });

    bank.move(day(1), 20_000, 'SALE');
    expect(await c.read()).toMatchObject({ outcome: 'kept', added: 1 });
    // Once a day is enough to note that nothing happened.
    expect(await c.read()).toMatchObject({ outcome: 'nothing_new' });
    expect((await c.detail()).imports).toHaveLength(2);
    expect(await c.state()).toMatchObject({ lastReadAt: expect.any(String), failingSince: null, stoppedAt: null, note: null });
  });

  it('asks again for the last two weeks, so that a late posting is not missed', async () => {
    const c = await Connected.open();
    bank.move(day(30), -100, 'old').move(day(5), -200, 'recent');
    await c.read();
    bank.ranges.length = 0;
    bank.move(day(4), -300, 'late', { purchased: day(25) });
    expect(await c.read()).toMatchObject({ added: 1 });
    expect(bank.ranges).toEqual([`${day(14 + 120)}..${day(0)}`]);
    expect((await c.detail()).gap.amount).toBe('0.00');
  });

  it('reads by itself when it is due, and signs as SOLVEN', async () => {
    const c = await Connected.open();
    const posted = ok(
      await c.s.b.owner.post(`${c.s.b.url}/journal`, {
        description: 'Opening',
        happenedOn: day(61),
        lines: [
          { accountId: c.account, direction: 'DEBIT', amount: '10000.00' },
          { accountId: await c.ledgerAccount('TESTCAP', 'EQUITY'), direction: 'CREDIT', amount: '10000.00' },
        ],
      }),
    );
    expect(posted.id).toBeTruthy();
    bank.move(day(9), -50_000, 'RENT');
    await world.app.tracker.runOnce();
    const d = await c.detail();
    expect(d.imports).toMatchObject([{ importedBy: 'SOLVEN', added: 1 }]);
    expect(d.matches).toMatchObject([{ how: 'automatic', by: 'SOLVEN', bank: [{ description: 'Balance before the first statement' }] }]);
    const { rows } = await world.admin.query(`select actor_type, actor_id from audit_events where org_id = $1 and action = 'statement.imported'`, [c.s.b.org]);
    expect(rows).toEqual([{ actor_type: 'system', actor_id: 'solven' }]);

    bank.asked.length = 0;
    await world.app.tracker.runOnce();
    expect(bank.asked).toEqual([]);
    await c.due();
    await world.app.tracker.runOnce();
    expect(bank.asked.length).toBeGreaterThan(0);
  });

  it('keeps trying when the bank does not answer, warns after six hours, and goes quiet once it works', async () => {
    const c = await Connected.open();
    bank.instead = () => ({ status: 503 });
    await world.app.tracker.runOnce();
    expect(await c.state()).toMatchObject({ stoppedAt: null, lastReadAt: null, failingSince: expect.any(String), note: expect.stringMatching(/503/) });
    expect(await c.alerts()).toEqual([]);
    const { rows } = await world.admin.query(
      `select next_read_at > now() + interval '25 minutes' and next_read_at < now() + interval '35 minutes' as soon from bank_feeds where id = $1`,
      [c.feed],
    );
    expect(rows[0].soon).toBe(true);
    await world.admin.query(`update bank_feeds set failing_since = now() - interval '7 hours' where id = $1`, [c.feed]);
    await world.app.tracker.runOnce();
    expect(await c.alerts()).toEqual([
      ['bank_feed_failing', expect.stringMatching(/^test could not be read from the bank for more than six hours\. .*SOLVEN keeps trying\.$/), `statements/${c.account}`],
    ]);
    bank.instead = undefined;
    await c.due();
    await world.app.tracker.runOnce();
    expect(await c.alerts()).toEqual([]);
    expect(await c.state()).toMatchObject({ failingSince: null, lastReadAt: expect.any(String) });
  });

  it('stops and asks for a person when waiting cannot help', async () => {
    const c = await Connected.open();
    bank.instead = (path) => (path.endsWith('/token') ? { status: 401 } : undefined);
    bank.endSessions();
    await world.app.tracker.runOnce();
    expect(await c.state()).toMatchObject({ stoppedAt: expect.any(String), note: expect.stringMatching(/does not accept these keys/) });
    expect(await c.alerts()).toEqual([
      ['bank_feed_stopped', expect.stringMatching(/^test is no longer read from the bank, because something needs you\./), `statements/${c.account}`],
    ]);
    bank.asked.length = 0;
    await c.due();
    await world.app.tracker.runOnce();
    expect(bank.asked).toEqual([]);
    bank.instead = undefined;
    ok(await c.owner.put(`${c.url}/${c.id}/keys`, { keys: KEYS }));
    await world.app.tracker.runOnce();
    expect(await c.state()).toMatchObject({ stoppedAt: null, lastReadAt: expect.any(String) });
    expect(await c.alerts()).toEqual([]);
  });

  it('notices when the bank changes its own history, and can start over', async () => {
    const c = await Connected.open();
    bank.move(day(9), -50_000, 'RENT').move(day(8), -1_250, 'CHARGES');
    await c.read();
    // Test banks make up new data from time to time.
    bank.movements = [];
    bank.move(day(7), -600, 'RENT').move(day(6), -1_250, 'CHARGES');
    expect(await c.read()).toMatchObject({ outcome: 'history_changed', missing: 2 });
    expect((await c.detail()).bank.total).toBe(3);
    expect(await c.state()).toMatchObject({ stoppedAt: expect.any(String), note: expect.stringMatching(/no longer sends 2 transactions/) });
    const removed = ok(await c.s.b.treasurer.delete(c.s.url('/imports', c.account)));
    expect(removed).toEqual({ removed: 1 });
    expect(await c.read()).toMatchObject({ outcome: 'kept', added: 2 });
    expect(await c.state()).toMatchObject({ stoppedAt: null });
  });

  it('keeps what does fit when one transaction is missing, and says how much', async () => {
    const c = await Connected.open();
    bank
      .move(day(9), -50_000, 'a')
      .move(day(8), -7_450, 'lost', { purchased: day(900) })
      .move(day(7), -100, 'b');
    expect(await c.read()).toMatchObject({ outcome: 'kept', added: 2, notes: [expect.stringMatching(/missing/)] });
    expect(await c.detail()).toMatchObject({ gap: { amount: '-74.50' }, imports: [{ checked: false }] });
    expect(await c.state()).toMatchObject({ stoppedAt: null, note: expect.stringMatching(/jumps once/) });
  });

  it('does not mix files with a connected account', async () => {
    const c = await Connected.open();
    const file = csv(0, [[day(5), 'x', 100]]);
    for (const path of ['/preview', '/imports']) expect((await c.s.b.treasurer.post(c.s.url(path, c.account), c.s.file(file))).code).toBe('READ_FROM_BANK');
    const other = await c.ledgerAccount('TEST3', 'ASSET');
    ok(await c.s.import(file, {}, other));
    expect((await c.link({ bankAccountId: SAVINGS, ledgerAccountId: other })).code).toBe('HAS_IMPORTED_FILES');
  });

  it('adds nothing twice when two readings run at once', async () => {
    const c = await Connected.open();
    bank.move(day(9), -50_000, 'a').move(day(8), -100, 'b');
    await c.s.b.treasurer.stepUp();
    const results = await Promise.all([c.read(), c.read(), world.app.tracker.runOnce().then(() => null)]);
    expect(results.filter((r) => r?.outcome === 'kept').length).toBeLessThanOrEqual(1);
    expect((await c.detail()).bank.total).toBe(3);
  });
});

describe('who may do what', () => {
  it('lets only owners and admins connect, bookkeepers read, and others look', async () => {
    const c = await Connected.open();
    const viewer = await world.join(c.owner, c.s.b.org, 'viewer');
    const one = `${c.url}/${c.id}`;
    const manage = (p: Person) => [
      p.post(c.url, { bank: 'investec', name: 'x', keys: KEYS }),
      p.put(`${one}/keys`, { keys: KEYS }),
      p.get(`${one}/accounts`),
      p.post(`${one}/feeds`, { bankAccountId: SAVINGS, ledgerAccountId: c.account, startsOn: day(5) }),
      p.delete(`${one}/feeds/${c.feed}`),
      p.delete(one),
    ];
    bank.asked.length = 0;
    for (const person of [viewer, c.s.b.treasurer, c.s.b.approver]) for (const reply of await Promise.all(manage(person))) expect(reply.code).toBe('PERMISSION_DENIED');
    for (const person of [viewer, c.s.b.approver]) {
      expect((await person.post(`${one}/feeds/${c.feed}/read`)).code).toBe('PERMISSION_DENIED');
      expect((await person.delete(c.s.url('/imports', c.account))).code).toBe('PERMISSION_DENIED');
    }
    // Refused before the bank heard anything.
    expect(bank.asked).toEqual([]);
    expect(ok(await viewer.get(c.url)).connections).toHaveLength(1);
    c.owner.autoStepUp = false;
    world.advance(3600);
    expect((await c.connect({ name: 'later' })).code).toBe('MFA_STEP_UP_REQUIRED');
    c.owner.autoStepUp = true;
  });

  it('does not let one organisation use the connection of another', async () => {
    const [c, other] = [await Connected.open(), await Connected.open()];
    const theirs = `${c.url}/${other.id}`;
    expect((await c.owner.get(`${theirs}/accounts`)).status).toBe(404);
    expect((await c.owner.put(`${theirs}/keys`, { keys: KEYS })).status).toBe(404);
    expect((await c.owner.delete(theirs)).status).toBe(404);
    expect((await c.owner.post(`${theirs}/feeds`, { bankAccountId: SAVINGS, ledgerAccountId: c.account, startsOn: day(5) })).status).toBe(404);
    expect((await c.owner.post(`${theirs}/feeds/${other.feed}/read`)).status).toBe(404);
    expect((await c.owner.delete(`${c.url}/${c.id}/feeds/${other.feed}`)).status).toBe(404);
    expect((await c.owner.post(`${c.url}/${other.id}/feeds/${c.feed}/read`)).status).toBe(404);
  });
});

describe('disconnecting', () => {
  it('erases the keys, stops reading and keeps what was read', async () => {
    const c = await Connected.open();
    bank.move(day(9), -50_000, 'a');
    await c.read();
    ok(await c.owner.delete(`${c.url}/${c.id}`));
    expect(await c.list()).toEqual([]);
    const { rows } = await world.admin.query('select envelope, revoked_at is not null as revoked from encrypted_credentials where org_id = $1', [c.s.b.org]);
    expect(rows).toEqual([{ envelope: null, revoked: true }]);
    expect((await c.detail()).bank.total).toBe(2);
    bank.asked.length = 0;
    // Only this organisation is due; the ones of earlier tests are not.
    await world.admin.query(`update bank_feeds set next_read_at = case when org_id = $1 then now() else now() + interval '1 day' end`, [c.s.b.org]);
    const claimed = await world.admin.query<{ feed_id: string }>('select feed_id from bank_feeds_claim(100)');
    expect(claimed.rows).toEqual([]);
    await world.app.tracker.runOnce();
    expect(bank.asked).toEqual([]);
    expect((await c.owner.post(`${c.url}/${c.id}/feeds/${c.feed}/read`)).status).toBe(404);
    // Connected again, the same account continues where it was.
    c.id = ok(await c.connect()).id;
    c.feed = ok(await c.link()).id;
    expect(await c.read()).toMatchObject({ outcome: 'nothing_new' });
  });

  it('can stop one account only', async () => {
    const c = await Connected.open();
    ok(await c.owner.delete(`${c.url}/${c.id}/feeds/${c.feed}`));
    expect((await c.list())[0].feeds).toEqual([]);
    expect((await c.owner.delete(`${c.url}/${c.id}/feeds/${c.feed}`)).status).toBe(404);
    expect((await c.s.b.treasurer.post(`${c.url}/${c.id}/feeds/${c.feed}/read`)).status).toBe(404);
  });

  it('says what to do when the keys were erased or overwritten on the credentials page', async () => {
    const c = await Connected.open();
    const [credential] = ok(await c.owner.get(`${c.s.b.url}/credentials`)).credentials;
    ok(await c.owner.put(`${c.s.b.url}/credentials/${credential.id}/secret`, { secret: 'something else entirely' }));
    expect(await c.read()).toMatchObject({ outcome: 'failed', message: expect.stringMatching(/Enter them again/) });
    ok(await c.owner.delete(`${c.s.b.url}/credentials/${credential.id}`));
    expect(await c.read()).toMatchObject({ outcome: 'failed', message: expect.stringMatching(/were erased/) });
    expect((await c.list())[0].keysErased).toBe(true);
    expect((await c.owner.put(`${c.url}/${c.id}/keys`, { keys: KEYS })).code).toBe('KEYS_ERASED');
  });
});

describe('rules the database keeps by itself', () => {
  it('lets SOLVEN keep only what came from a bank, and match only what is certain', async () => {
    const c = await Connected.open();
    const statement = (format: string) =>
      asApi(
        c.s.b.org,
        `insert into statements (id, org_id, ledger_account_id, format, file_name, file_hash, starts_on, ends_on, checked, added) values (gen_random_uuid(), $1, $2, $3, 'x', repeat('0', 64), current_date, current_date, false, 0)`,
        [c.s.b.org, c.account, format],
      );
    expect(await statement('bank')).toBe('allowed');
    expect(await statement('csv')).toBe('automatic_imports_come_from_a_bank');
    const match = (how: string) =>
      asApi(c.s.b.org, 'insert into statement_matches (id, org_id, ledger_account_id, how) values (gen_random_uuid(), $1, $2, $3)', [c.s.b.org, c.account, how]);
    expect(await match('automatic')).toBe('allowed');
    expect(await match('manual')).toBe('automatic_matches_are_certain');
    expect(await match('recorded')).toBe('automatic_matches_are_certain');
    expect(await asApi(c.s.b.org, 'delete from bank_feeds', [])).toMatch(/permission denied/);
    expect(await asApi(c.s.b.org, `update bank_feeds set ledger_account_id = $1`, [c.s.b.bank])).toMatch(/permission denied/);
  });
});
