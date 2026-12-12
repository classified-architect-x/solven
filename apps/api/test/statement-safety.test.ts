import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { Banking, day } from './support/banking.js';
import { Business, ok } from './support/business.js';
import { World } from './support/harness.js';
import { csv, ofx } from './support/statements.js';

let world: World;
beforeAll(async () => {
  world = await World.start();
});
afterAll(() => world.stop());

const open = async (options: Parameters<typeof Business.open>[1] = {}) => Banking.open(await Business.open(world, options));
const START = 1_000_000;
const ymd = (ago: number) => day(ago).replaceAll('-', '');
const bankFile = (account: string, lines: { date: string; amount: string; id: string; name: string }[] = [{ date: ymd(8), amount: '-10.00', id: 'F1', name: 'Fee' }]) =>
  ofx({ account, start: ymd(9), end: ymd(5), asOf: ymd(5), balance: '9990.00', lines });

/** Run statements as the API's own database role, the way a fault or an intruder in the API would. */
async function asApi(org: string, ...statements: [string, unknown[]][]): Promise<string> {
  const client = new pg.Client({ connectionString: inject('appUrl') });
  await client.connect();
  try {
    await client.query('begin');
    await client.query(`select set_config('app.org_id', $1, true)`, [org]);
    for (const [sql, values] of statements) await client.query(sql, values);
    await client.query('commit');
    return 'allowed';
  } catch (err) {
    const e = err as pg.DatabaseError;
    return e.constraint ?? e.message;
  } finally {
    await client.end();
  }
}

describe('matching by hand', () => {
  it('accepts several lines on either side when both add up to the same, and can be undone', async () => {
    const s = await open();
    await s.entry(s.b.payables, s.b.bank, '300.00', 30, 'Supplier A');
    await s.entry(s.b.payables, s.b.bank, '200.00', 30, 'Supplier B');
    ok(await s.import(csv(START, [[day(8), 'Batch payment', -50_000]])));
    const d = await s.detail();
    const [batch] = d.bank.lines;
    const [a, b] = d.ledger.lines;
    expect(await s.match([batch.id], [a.id])).toMatchObject({ status: 422, code: 'UNEQUAL_MATCH' });
    expect(await s.match([batch.id], [])).toMatchObject({ code: 'NOTHING_TO_MATCH' });
    expect(await s.match([batch.id, batch.id], [])).toMatchObject({ code: 'NOTHING_TO_MATCH' });
    const { id } = ok(await s.match([batch.id], [a.id, b.id]));
    expect(await s.detail()).toMatchObject({ bank: { total: 0 }, ledger: { total: 0 } });
    expect(await s.match([batch.id], [a.id, b.id])).toMatchObject({ status: 409, code: 'NO_LONGER_OPEN' });

    ok(await s.b.treasurer.delete(s.url(`/matches/${id}`)));
    expect(await s.detail()).toMatchObject({ bank: { total: 1 }, ledger: { total: 2 } });
    expect((await s.b.treasurer.delete(s.url(`/matches/${id}`))).status).toBe(404);
  });

  it('offers certain matches again when the ledger catches up later', async () => {
    const s = await open();
    ok(await s.import(csv(START, [[day(8), 'Rent', -50_000]])));
    await s.entry(s.b.payables, s.b.bank, '500.00', 7, 'Rent');
    const d = await s.detail();
    expect(d).toMatchObject({ ready: 1, bank: { lines: [{ candidates: [{ description: 'Rent', date: day(7) }] }] } });
    expect(ok(await s.b.treasurer.post(s.url('/matches/ready')))).toEqual({ matched: 1 });
    expect(ok(await s.b.treasurer.post(s.url('/matches/ready')))).toEqual({ matched: 0 });
  });

  it('never matches lines of another account or organisation', async () => {
    const [s, other] = [await open(), await open()];
    for (const x of [s, other]) ok(await x.import(csv(START, [[day(8), 'Rent', -50_000]])));
    await other.entry(other.b.payables, other.b.bank, '500.00', 30);
    await s.entry(s.b.payables, s.b.savings, '500.00', 30);
    const [mine, theirs] = [(await s.detail()).bank.lines[0], (await other.detail()).ledger.lines[0]];
    expect(await s.match([mine.id], [theirs.id])).toMatchObject({ code: 'NO_LONGER_OPEN' });
    const { rows } = await world.admin.query<{ id: string }>(`select id::text from journal_lines where account_id = $1 and direction = 'CREDIT'`, [s.b.savings]);
    expect(await s.match([mine.id], [rows[0]?.id as string])).toMatchObject({ code: 'NO_LONGER_OPEN' });
    expect((await s.b.treasurer.get(`${s.b.url}/accounts/${other.b.bank}/statement`)).status).toBe(404);
    expect((await s.b.treasurer.get(other.url())).status).toBe(404);
    expect((await s.record([mine.id], other.b.payables)).status).toBe(404);
  });
});

describe('recording bank lines', () => {
  it('does not record a line that may be a payment SOLVEN is still following', async () => {
    const s = await open();
    const id = await s.b.approved(s.b.payment(await s.b.recipient('0003'), '500.00')); // the answer of the simulated bank gets lost
    ok(await s.b.act(id, 'execute', s.b.treasurer));
    expect(await s.b.state(id)).toBe('OUTCOME_UNKNOWN');
    ok(await s.import(csv(START, [[day(1), 'SUPPLIER', -50_000]])));
    const [found] = (await s.detail()).bank.lines;
    expect(found.openPayment).toMatchObject({ id });
    expect(await s.record([found.id], s.fees)).toMatchObject({ status: 409, code: 'OPEN_PAYMENT' });
    expect(await s.b.balances()).toMatchObject({ BANK: { ledger: '10000.00', held: '500.00' } });
    // A person who knows better can say so, and that is on record.
    ok(await s.record([found.id], s.fees, { notAnOpenPayment: true }));
    const { rows } = await world.admin.query(`select detail from audit_events where org_id = $1 and action = 'statement.recorded'`, [s.b.org]);
    expect(rows[0].detail).toMatchObject({ entries: 1, notAnOpenPayment: true });
  });

  it('follows the same rules as any other entry', async () => {
    const s = await open();
    const dollars = ok(await s.b.owner.post(`${s.b.url}/accounts`, { code: 'USD', name: 'Dollars', type: 'EXPENSE', currency: 'USD' })).id;
    ok(await s.import(csv(START, [[day(1), 'Huge', -1_000_100]])));
    const [huge] = (await s.detail()).bank.lines;
    expect((await s.record([huge.id], s.fees)).code).toBe('INSUFFICIENT_FUNDS');
    expect((await s.record([huge.id], dollars)).code).toBe('CURRENCY_MISMATCH');
    expect((await s.record([huge.id], s.b.bank)).code).toBe('SAME_ACCOUNT');
    expect((await s.record([], s.fees)).status).toBe(400);
    expect((await s.detail()).bank.total).toBe(1);

    // Money set aside for an approved payment stays set aside.
    const t = await open();
    await t.b.approved(t.b.payment(await t.b.recipient(), '500.00'));
    ok(await t.import(csv(START, [[day(1), 'Other', -960_000]])));
    expect((await t.record([(await t.detail()).bank.lines[0].id], t.fees)).code).toBe('FUNDS_HELD');
  });

  it('does not accept an entry from the future', async () => {
    const s = await open();
    const lines = [
      { accountId: s.b.bank, direction: 'DEBIT', amount: '1.00' },
      { accountId: s.b.capital, direction: 'CREDIT', amount: '1.00' },
    ];
    expect((await s.b.owner.post(`${s.b.url}/journal`, { description: 'x', happenedOn: day(-3), lines })).code).toBe('DATE_IN_FUTURE');
    expect((await s.b.owner.post(`${s.b.url}/journal`, { description: 'x', happenedOn: '2026-02-30', lines })).status).toBe(400);
  });
});

describe('the right bank account', () => {
  it('refuses a statement of another bank account, and one account in two places', async () => {
    const s = await open();
    expect(ok(await s.import(bankFile('62005551234')))).toMatchObject({ added: 1 });
    expect((await s.summary()).bankAccount).toBe('1234');
    const wrong = await s.import(bankFile('62005559999', [{ date: ymd(6), amount: '-11.00', id: 'F2', name: 'x' }]));
    expect(wrong).toMatchObject({ status: 409, code: 'OTHER_BANK_ACCOUNT' });
    expect(wrong.body.error.message).toMatch(/ending in 9999.*ending in 1234/);
    const twice = await s.import(bankFile('6200-555 1234'), {}, s.b.savings);
    expect(twice).toMatchObject({ status: 409, code: 'OTHER_BANK_ACCOUNT' });
    expect(twice.body.error.message).toMatch(/already belong to "bank"/);
    // Another business may bank there too, and is told nothing.
    const other = await open();
    ok(await other.import(bankFile('62005551234')));
  });

  it('keeps the account number out of the tables, the audit trail and the logs', async () => {
    const s = await open();
    ok(await s.import(bankFile('62007778888'), { name: 'Statement 62007778888 20261130 Old 12345678.ofx' }));
    expect((await s.detail()).imports[0].fileName).toBe('Statement ...8888 20261130 Old ...5678.ofx');
    for (const table of ['statement_accounts', 'statements', 'audit_events']) {
      const { rows } = await world.admin.query(`select * from ${table} where org_id = $1`, [s.b.org]);
      expect(rows.length).toBeGreaterThan(0);
      expect(JSON.stringify(rows)).not.toContain('62007778888');
    }
    expect(world.logs.join('')).not.toContain('62007778888');
  });

  it('takes statements only for bank accounts and cards in ordinary currencies', async () => {
    const s = await open();
    const coins = ok(await s.b.owner.post(`${s.b.url}/accounts`, { code: 'COINS', name: 'Coins', type: 'ASSET', currency: 'BTC' })).id;
    for (const account of [s.b.capital, s.fees, coins])
      expect(await s.import(csv(0, [[day(1), 'a', 100]]), {}, account)).toMatchObject({ status: 422, code: 'NOT_A_BANK_ACCOUNT' });
    const ids = ok(await s.b.owner.get(`${s.b.url}/statements`)).accounts.map((a: any) => a.code);
    expect(ids).toEqual(['BANK', 'PAYABLES', 'SAVINGS']);
    const empty = ok(await s.b.owner.post(`${s.b.url}/accounts`, { code: 'OLD', name: 'Old', type: 'ASSET', currency: 'ZAR' })).id;
    ok(await s.b.owner.post(`${s.b.url}/accounts/${empty}/close`));
    expect((await s.import(csv(0, [[day(1), 'a', 100]]), {}, empty)).code).toBe('ACCOUNT_CLOSED');
  });
});

describe('who may do what', () => {
  it('lets readers look and only bookkeepers change, after a fresh second factor', async () => {
    const s = await open();
    const imported = ok(await s.import(csv(START, [[day(8), 'Rent', -50_000]])));
    const viewer = await world.join(s.b.owner, s.b.org, 'viewer');
    const [opening] = (await s.detail(undefined, viewer)).matches;
    const [rent] = (await s.detail(undefined, viewer)).bank.lines;
    const file = s.file(csv(START, [[day(7), 'x', -100]]));
    for (const person of [viewer, s.b.approver]) {
      expect((await person.post(s.url('/preview'), file)).code).toBe('PERMISSION_DENIED');
      expect((await person.post(s.url('/imports'), file)).code).toBe('PERMISSION_DENIED');
      expect((await person.post(s.url('/matches'), { bankLineIds: [rent.id], ledgerLineIds: [] })).code).toBe('PERMISSION_DENIED');
      expect((await person.post(s.url('/matches/ready'))).code).toBe('PERMISSION_DENIED');
      expect((await person.delete(s.url(`/matches/${opening.id}`))).code).toBe('PERMISSION_DENIED');
      expect((await person.delete(s.url(`/imports/${imported.id}`))).code).toBe('PERMISSION_DENIED');
      expect((await person.post(s.url('/entries'), { bankLineIds: [rent.id], otherAccountId: s.fees })).code).toBe('PERMISSION_DENIED');
    }
    s.b.treasurer.autoStepUp = false;
    world.advance(3600);
    expect((await s.import(csv(START, [[day(7), 'x', -100]]))).code).toBe('MFA_STEP_UP_REQUIRED');
    expect((await world.anonymous().get(s.url())).status).toBe(401);
  });
});

describe('taking an import back', () => {
  it('removes only the newest one, undoes its matches and leaves the ledger alone', async () => {
    const s = await open();
    const [first, second] = [csv(START, [[day(20), 'a', -1_000]]), csv(START - 1_000, [[day(9), 'b', -2_000]])];
    const one = ok(await s.import(first)).id;
    const two = ok(await s.import(second)).id;
    const b = (await s.detail()).bank.lines.find((l: any) => l.description === 'b');
    ok(await s.record([b.id], s.fees));
    const balances = await s.b.balances();
    expect(await s.b.treasurer.delete(s.url(`/imports/${one}`))).toMatchObject({ status: 409, code: 'NOT_THE_NEWEST' });
    ok(await s.b.treasurer.delete(s.url(`/imports/${two}`)));
    expect(await s.b.balances()).toEqual(balances);
    expect(await s.detail()).toMatchObject({ covered: { to: day(20) }, ledger: { total: 1 } });
    // Imported again, the line finds the entry that was made from it.
    expect(ok(await s.import(second))).toMatchObject({ added: 1, matched: 1 });

    const other = await open();
    expect((await other.b.treasurer.delete(other.url(`/imports/${one}`))).status).toBe(404);
  });

  it('forgets the bank account with the last import', async () => {
    const s = await open();
    const { id } = ok(await s.import(bankFile('62001112222')));
    ok(await s.b.treasurer.delete(s.url(`/imports/${id}`)));
    expect(ok(await s.import(bankFile('62003334444')))).toMatchObject({ added: 1 });
  });
});

describe('rules the database keeps by itself', () => {
  it('refuses unequal, foreign and revived matches', async () => {
    const s = await open();
    await s.entry(s.b.payables, s.b.bank, '300.00', 30);
    await s.entry(s.b.payables, s.b.savings, '500.00', 30);
    ok(await s.import(csv(START, [[day(8), 'Rent', -50_000]])));
    const d = await s.detail();
    const [bankLine, small] = [d.bank.lines[0].id, d.ledger.lines[0].id];
    const { rows } = await world.admin.query<{ id: string }>(`select id::text from journal_lines where account_id = $1 and direction = 'CREDIT'`, [s.b.savings]);
    const id = '11111111-1111-4111-8111-111111111111';
    const match: [string, unknown[]] = [
      `insert into statement_matches (id, org_id, ledger_account_id, how, matched_by) values ($1, $2, $3, 'manual', $4)`,
      [id, s.b.org, s.b.bank, s.b.owner.id],
    ];
    const bank: [string, unknown[]] = ['update statement_lines set match_id = $1 where id = $2', [id, bankLine]];
    const book = (line: string): [string, unknown[]] => ['insert into statement_match_entries (journal_line_id, org_id, match_id) values ($1, $2, $3)', [line, s.b.org, id]];
    expect(await asApi(s.b.org, match, bank, book(small))).toBe('statement_match_balanced');
    expect(await asApi(s.b.org, match, bank)).toBe('statement_match_balanced');
    expect(await asApi(s.b.org, match, bank, book(rows[0]?.id as string))).toBe('statement_match_balanced');
    expect(await asApi(s.b.org, match)).toBe('statement_match_balanced');

    const made = ok(await s.record([bankLine], s.fees));
    expect(made.entries).toBe(1);
    const m = (await s.detail()).matches.find((x: any) => x.how === 'recorded').id;
    expect(await asApi(s.b.org, ['update statement_lines set match_id = null where id = $1', [bankLine]])).toBe('statement_match_balanced');
    expect(await asApi(s.b.org, ['delete from statement_match_entries where match_id = $1', [m]])).toBe('statement_match_balanced');
    ok(await s.b.treasurer.delete(s.url(`/matches/${m}`)));
    expect(await asApi(s.b.org, ['update statement_matches set undone_at = null, undone_by = null where id = $1', [m]])).toMatch(/stays undone/);
    expect(await asApi(s.b.org, ['update statement_lines set match_id = $1 where id = $2', [m, bankLine]])).toBe('statement_match_balanced');
  });

  it('does not let anyone change what the bank said', async () => {
    const s = await open();
    const { id } = ok(await s.import(csv(START, [[day(20), 'a', -1_000]])));
    ok(await s.import(csv(START - 1_000, [[day(9), 'b', -2_000]])));
    for (const sql of [
      'update statement_lines set amount = -1',
      `update statement_lines set description = 'x'`,
      'delete from statement_lines',
      'update statements set closing = 0',
      'delete from statement_matches',
      `update statement_lines set fingerprint = 'x'`,
      'update statements set imported_at = now()',
    ])
      expect([sql, await asApi(s.b.org, [sql, []])]).toEqual([sql, expect.stringMatching(/permission denied/)]);
    expect(await asApi(s.b.org, ['delete from statements where id = $1', [id]])).toBe('statement_newest_first');
    expect(await asApi(s.b.org, ['select 1 / (select count(*) from alert_conditions)', []])).toMatch(/permission denied/);
  });

  it('shows one organisation nothing of another', async () => {
    const [s, other] = [await open(), await open()];
    ok(await s.import(bankFile('62001110000')));
    for (const table of ['statements', 'statement_lines', 'statement_accounts', 'statement_matches', 'statement_match_entries'])
      expect([table, await asApi(other.b.org, [`select 1 / count(*) from ${table} where org_id = '${s.b.org}'`, []])]).toEqual([table, 'division by zero']);
    const [line] = (await s.detail()).bank.lines;
    expect(
      await asApi(
        other.b.org,
        ['select 1 / (select statement_gap($1) + 1)::int', [s.b.bank]],
        [`do $$ begin if statement_gap('${s.b.bank}') is not null then raise exception 'leaked'; end if; end $$`, []],
      ),
    ).toBe('allowed');
    expect(line.description).toBe('Fee');
  });
});

describe('alerts about statements', () => {
  const kinds = async (s: Banking) => {
    await world.app.tracker.runOnce();
    const { alerts } = ok(await s.b.owner.get(`${s.b.url}/alerts`));
    return Object.fromEntries(alerts.filter((a: any) => a.link === `statements/${s.b.bank}`).map((a: any) => [a.kind, a.message]));
  };

  it('says what does not fit, but not while someone is still working on it', async () => {
    const s = await open();
    await s.entry(s.b.payables, s.b.bank, '70.00', 30, 'Sent long ago');
    await s.entry(s.b.payables, s.b.bank, '80.00', 3, 'Just sent');
    ok(await s.import(csv(START, [[day(20), 'a', -1_000]])));
    ok(await s.import(csv(START - 5_000, [[day(2), 'b', -2_000]])));
    expect(await kinds(s)).toEqual({});
    await s.age();
    expect(await kinds(s)).toEqual({
      statement_gap: expect.stringMatching(/bank do not add up: 40\.00 ZAR is missing/),
      entry_not_on_statement: expect.stringMatching(/^1 ledger entry for bank should be on the bank statement by now, but is not/),
      statement_unexplained: expect.stringMatching(/^2 lines on the bank statement of bank are not in the ledger/),
    });
    expect((await s.detail()).ledger.lines.map((l: any) => [l.description, l.overdue])).toEqual([
      ['Sent long ago', true],
      ['Just sent', false],
    ]);
  });

  it('goes quiet by itself once everything is explained', async () => {
    const s = await open();
    ok(await s.import(csv(START, [[day(20), 'a', -1_000]])));
    await s.age();
    expect(Object.keys(await kinds(s))).toEqual(['statement_unexplained']);
    ok(await s.record([(await s.detail()).bank.lines[0].id], s.fees));
    expect(await kinds(s)).toEqual({});
  });
});
