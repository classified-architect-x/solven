import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
const texts = (lines: { description: string }[]) => lines.map((l) => l.description);
// The ledger starts with 10 000.00 in the bank, posted today.
const START = 1_000_000;

describe('importing a statement', () => {
  it('changes no money: it only adds evidence, matches what is certain and shows the rest', async () => {
    const s = await open();
    await s.entry(s.b.payables, s.b.bank, '500.00', 8, 'Rent');
    const before = await s.b.balances();
    const text = csv(START, [
      [day(9), 'RENT NOVEMBER', -50_000],
      [day(8), 'Bank charges', -1_250],
      [day(7), 'Customer Mokoena', 200_000],
    ]);

    const preview = ok(await s.preview(text));
    expect(preview).toMatchObject({
      format: 'csv',
      csv: { problem: null, columns: ['Date', 'Description', 'Amount', 'Balance'] },
      statement: {
        from: day(9),
        to: day(7),
        checked: true,
        fresh: 3,
        known: 0,
        suspected: [],
        moneyIn: { count: 1, total: { amount: '2000.00' } },
        moneyOut: { count: 2, total: { amount: '-512.50' } },
        opening: { amount: '10000.00' },
        closing: { amount: '11487.50' },
        gapAfter: { amount: '0.00' },
      },
    });
    expect(await s.summary()).toMatchObject({ imports: 0, gap: null });

    // The opening balance and the rent find their entries. The rest needs a person.
    expect(ok(await s.import(text))).toMatchObject({ added: 3, known: 0, leftOut: 0, matched: 2 });
    const d = await s.detail();
    expect(texts(d.bank.lines)).toEqual(['Bank charges', 'Customer Mokoena']);
    expect(d).toMatchObject({
      covered: { from: day(9), to: day(7) },
      bankBalance: { amount: { amount: '11487.50' }, on: day(7) },
      ledgerBalance: { amount: '9500.00' },
      gap: { amount: '0.00' },
      ready: 0,
      ledger: { total: 0, overdue: 0 },
      imports: [{ fileName: 'statement.csv', checked: true, added: 3, canRemove: true }],
    });
    expect(d.matches.map((m: any) => [m.how, m.bank[0].description, m.ledger[0].description])).toContainEqual(['automatic', 'RENT NOVEMBER', 'Rent']);
    expect(await s.b.balances()).toEqual(before);
  });

  it('posts what the ledger did not know, dated as the bank dated it, until both agree', async () => {
    const s = await open();
    ok(
      await s.import(
        csv(START, [
          [day(8), 'Bank charges', -1_250],
          [day(7), 'Customer', 200_000],
          [day(6), 'Card fee', -300],
        ]),
      ),
    );
    const [charges, customer, card] = (await s.detail()).bank.lines;
    expect(ok(await s.record([charges.id, card.id], s.fees))).toEqual({ entries: 2 });
    expect(ok(await s.record([customer.id], s.sales, { description: 'Sale 88' }))).toEqual({ entries: 1 });

    expect(await s.detail()).toMatchObject({ bankBalance: { amount: { amount: '11984.50' } }, ledgerBalance: { amount: '11984.50' }, bank: { total: 0 }, ledger: { total: 0 } });
    const { entries } = ok(await s.b.owner.get(`${s.b.url}/journal?limit=3`));
    expect(entries.map((e: any) => [e.description, e.happenedOn, e.kind])).toEqual([
      ['Sale 88', day(7), 'manual'],
      ['Card fee', day(6), 'manual'],
      ['Bank charges', day(8), 'manual'],
    ]);
    expect(await s.b.balances()).toMatchObject({ FEES: { ledger: '15.50' }, SALES: { ledger: '2000.00' } });
    expect(await s.b.imbalance()).toBe('0');
    expect((await s.record([card.id], s.fees)).code).toBe('NO_LONGER_OPEN');
  });

  it('takes only what is new from overlapping files, and keeps equal purchases apart', async () => {
    const s = await open();
    const rows = [
      [day(9), 'Coffee', -350],
      [day(8), 'Coffee', -350],
      [day(8), 'Coffee', -350],
      [day(5), 'Lunch', -900],
      [day(4), 'Coffee', -350],
    ] as const;
    ok(await s.import(csv(START, rows.slice(0, 2))));
    expect(ok(await s.import(csv(START, rows)))).toMatchObject({ added: 3, known: 2, leftOut: 0 });
    expect(ok(await s.import(csv(START - 1_950, [...rows.slice(4), [day(3), 'Tea', -200]])))).toMatchObject({ added: 1, known: 1 });
    expect(await s.detail()).toMatchObject({ bank: { total: 6 }, gap: { amount: '0.00' } });
    expect((await s.import(csv(START, rows))).code).toBe('NOTHING_NEW');
    expect((await s.detail()).imports).toHaveLength(3);
  });

  it('keeps a later balance even when nothing moved', async () => {
    const s = await open();
    const file = (end: number, lines: Parameters<typeof ofx>[0] = {}) =>
      ofx({
        start: day(20).replaceAll('-', ''),
        end: day(end).replaceAll('-', ''),
        asOf: day(end).replaceAll('-', ''),
        balance: '9900.00',
        lines: [{ date: day(15).replaceAll('-', ''), amount: '-100.00', id: 'Z1', name: 'Fee' }],
        ...lines,
      });
    ok(await s.import(file(10)));
    expect((await s.import(file(10))).code).toBe('NOTHING_NEW');
    expect(ok(await s.import(file(3)))).toMatchObject({ added: 0, known: 1 });
    expect(await s.detail()).toMatchObject({ covered: { to: day(3) }, bankBalance: { on: day(3) }, gap: { amount: '0.00' } });
  });

  it('asks about lines that look like earlier ones in other words', async () => {
    const s = await open();
    ok(await s.import(csv(START, [[day(9), 'POS 4411 SHOP', -5_000]])));
    const ymd = (ago: number) => day(ago).replaceAll('-', '');
    const other = ofx({
      start: ymd(10),
      end: ymd(5),
      asOf: ymd(5),
      balance: '9920.00',
      lines: [
        { date: ymd(8), amount: '-50.00', id: 'N1', name: 'Shop' },
        { date: ymd(6), amount: '-30.00', id: 'N2', name: 'Parking' },
      ],
    });
    expect(ok(await s.preview(other)).statement).toMatchObject({
      fresh: 1,
      suspectedTotal: 1,
      suspected: [{ description: 'Shop', likeDescription: 'POS 4411 SHOP', likeDate: day(9) }],
    });
    expect((await s.import(other)).code).toBe('SUSPECTED_DUPLICATES');
    expect(ok(await s.import(other, { suspected: 'leave_out' }))).toMatchObject({ added: 1, leftOut: 1 });
    expect(await s.detail()).toMatchObject({ gap: { amount: '0.00' }, bank: { total: 2 } });

    // Added instead, the same file does not add up any more, and the page says by how much.
    const t = await open();
    ok(await t.import(csv(START, [[day(9), 'POS 4411 SHOP', -5_000]])));
    ok(await t.import(other, { suspected: 'add' }));
    expect(await t.detail()).toMatchObject({ gap: { amount: '50.00' }, bank: { total: 3 } });
  });

  it('notices a period that was skipped, and is satisfied once it is filled in', async () => {
    const s = await open();
    const [october, november, december] = [csv(START, [[day(40), 'a', -1_000]]), csv(START - 1_000, [[day(20), 'b', -2_000]]), csv(START - 3_000, [[day(2), 'c', -4_000]])];
    ok(await s.import(october));
    expect(ok(await s.preview(december)).statement).toMatchObject({ gapAfter: { amount: '-20.00' } });
    ok(await s.import(december));
    expect(await s.summary()).toMatchObject({ gap: { amount: '-20.00' }, imports: 2 });
    expect(ok(await s.preview(november)).statement).toMatchObject({ gapAfter: { amount: '0.00' } });
    ok(await s.import(november));
    expect(await s.summary()).toMatchObject({ gap: { amount: '0.00' }, coveredTo: day(2) });
  });

  it('compares no totals when the first file gave no balance to begin with', async () => {
    const s = await open();
    ok(await s.import(`Date,Description,Amount\n${day(20)},a,-10.00`));
    ok(await s.import(csv(START - 1_000, [[day(9), 'b', -2_000]])));
    expect(await s.detail()).toMatchObject({ gap: null, bankBalance: null, bank: { total: 2 } });
    expect(await s.summary()).toMatchObject({ gap: null, openLines: 2 });
  });

  it('does not go back behind the opening balance', async () => {
    const s = await open();
    ok(await s.import(csv(START, [[day(9), 'a', -1_000]])));
    expect(await s.import(csv(START + 500, [[day(20), 'older', -500]]))).toMatchObject({ status: 409, code: 'OLDER_THAN_FIRST' });
  });

  it('reads a credit card as a debt that purchases add to', async () => {
    const s = await open();
    const card = ok(await s.b.owner.post(`${s.b.url}/accounts`, { code: 'CARD', name: 'Card', type: 'LIABILITY', currency: 'ZAR' })).id;
    ok(await s.import(csv(0, [[day(9), 'Fuel', -40_000]]), {}, card));
    const [fuel] = (await s.detail(card)).bank.lines;
    ok(await s.b.treasurer.post(s.url('/entries', card), { bankLineIds: [fuel.id], otherAccountId: s.fees }));
    expect(await s.detail(card)).toMatchObject({ ledgerBalance: { amount: '-400.00' }, bankBalance: { amount: { amount: '-400.00' } }, bank: { total: 0 } });
    expect(await s.b.balances()).toMatchObject({ CARD: { ledger: '400.00' } });
  });

  it('asks how an unclear file is laid out, and remembers the answer for that account', async () => {
    const s = await open();
    const unclear = (rows: string[]) => ['Date,Description,Amount', ...rows].join('\n');
    const [month] = [day(40).slice(5, 7)];
    const file = unclear([`05/${month}/${day(40).slice(0, 4)},a,-1.50`]);
    const first = ok(await s.preview(file));
    expect(first).toMatchObject({ statement: null, csv: { problem: expect.stringMatching(/day or the month/) } });
    expect(await s.import(file)).toMatchObject({ status: 422, code: 'STATEMENT_UNREADABLE' });
    ok(await s.import(file, { layout: { ...first.csv.layout, dateOrder: 'DMY' } }));
    // Also when the bank puts more rows above the table next time.
    const next = `Printed today\n\n${unclear([`06/${month}/${day(40).slice(0, 4)},b,-2.50`])}`;
    expect(ok(await s.preview(next))).toMatchObject({ csv: { layout: { dateOrder: 'DMY', skip: 3 } }, statement: { fresh: 1, gapAfter: null, checked: false } });
  });

  it('refuses files that are too large, damaged on the way, or not a statement', async () => {
    const s = await open();
    expect((await s.import('x'.repeat(3 * 1024 * 1024 + 10))).status).toBeGreaterThanOrEqual(400);
    expect(await s.b.treasurer.post(s.url('/preview'), { name: 'a', content: 'x'.repeat(5_000_000) })).toMatchObject({ status: 413 });
    expect(await s.b.treasurer.post(s.url('/preview'), { name: 'a', content: '!!!!' })).toMatchObject({ code: 'STATEMENT_UNREADABLE' });
    // Base64 readers skip what they do not know, which would quietly change the file.
    const { content } = s.file(csv(START, [[day(9), 'a', -1_000]]));
    const changed = await s.b.treasurer.post(s.url('/preview'), { name: 'a', content: `${content.slice(0, 40)}!${content.slice(41)}` });
    expect(changed.body.error.message).toMatch(/did not arrive whole/);
    expect((await s.preview('%PDF-1.7')).body.error.message).toMatch(/PDF/);
    // Only these routes take large bodies.
    expect((await s.b.owner.post(`${s.b.url}/journal`, { description: 'x'.repeat(70_000), lines: [] })).status).toBe(413);
    expect((await s.summary()).imports).toBe(0);
  });

  it('lets only one of two simultaneous imports of a file through', async () => {
    const s = await open();
    const text = csv(START, [[day(9), 'a', -1_000]]);
    await s.b.treasurer.stepUp();
    const results = await Promise.all([s.import(text), s.import(text), s.import(text)]);
    expect(results.map((r) => r.code ?? 'imported').sort()).toEqual(['NOTHING_NEW', 'NOTHING_NEW', 'imported']);
    expect((await s.detail()).bank.total).toBe(1);
  });

  it('waits while someone else is working on the same account', async () => {
    const s = await open();
    await s.b.treasurer.stepUp();
    await world.admin.query('begin');
    await world.admin.query('select 1 from ledger_accounts where id = $1 for no key update', [s.b.bank]);
    const importing = s.import(csv(START, [[day(9), 'a', -1_000]]));
    const first = await Promise.race([importing.then(() => 'went ahead'), new Promise((resolve) => setTimeout(resolve, 800, 'waited'))]);
    await world.admin.query('commit');
    expect(first).toBe('waited');
    expect(ok(await importing)).toMatchObject({ added: 1 });
  });
});
