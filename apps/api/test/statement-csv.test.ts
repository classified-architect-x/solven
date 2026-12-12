import { describe, expect, it } from 'vitest';
import { type CsvLayout, parseCsv, readCsv } from '../src/statements/csv.js';
import type { ReadContext } from '../src/statements/statement.js';

const ctx: ReadContext = { currency: 'ZAR', exponent: 2, today: '2026-12-12' };
const csv = (text: string, layout?: CsvLayout) => readCsv(text, ctx, layout);
const brief = (lines: readonly { date: string; amount: bigint; description: string }[] = []) => lines.map((l) => `${l.date} ${l.amount} ${l.description}`);

describe('CSV', () => {
  const plain = ['Date,Description,Amount,Balance', '2026-11-03,Rent,-500.00,500.00', '2026-11-05,"Sale, shop",250.00,750.00', '2026-11-09,Fee,-5.50,744.50'].join('\n');

  it('reads a file with a running balance and proves it complete', () => {
    const { statement, problem, layout, columns } = csv(plain);
    expect(problem).toBeNull();
    expect(columns).toEqual(['Date', 'Description', 'Amount', 'Balance']);
    expect(layout).toMatchObject({ delimiter: ',', skip: 1, date: 0, description: [1], amount: 2, balance: 3, decimal: '.' });
    expect(statement).toMatchObject({ opening: 100000n, closing: { amount: 74450n, on: '2026-11-09' }, checked: true, from: '2026-11-03', to: '2026-11-09' });
    expect(brief(statement?.lines)).toEqual(['2026-11-03 -50000 Rent', '2026-11-05 25000 Sale, shop', '2026-11-09 -550 Fee']);
  });

  it('reads newest-first files, also when the lines of one day run the other way', () => {
    const [head, ...rows] = plain.split('\n');
    expect(csv([head, ...rows.reverse()].join('\n')).statement).toEqual(csv(plain).statement);
    const mixed = ['Date,Text,Amount,Balance', '2026-11-04,c,1.00,6.00', '2026-11-04,d,2.00,8.00', '2026-11-03,a,2.00,2.00', '2026-11-03,b,3.00,5.00'].join('\n');
    expect(brief(csv(mixed).statement?.lines)).toEqual(['2026-11-03 200 a', '2026-11-03 300 b', '2026-11-04 100 c', '2026-11-04 200 d']);
  });

  it('notices a missing or changed row by the balances', () => {
    const rows = plain.split('\n');
    const missing = [...rows.slice(0, 2), ...rows.slice(3)].join('\n');
    expect(csv(missing)).toMatchObject({ statement: null, problem: expect.stringMatching(/do not follow from its amounts, first at row 3/) });
    expect(csv(plain.replace('250.00', '260.00')).statement).toBeNull();
    const without = csv(missing, { ...csv(missing).layout, balance: null }).statement;
    expect(without?.checked).toBe(false);
    expect(without?.closing).toBeUndefined();
  });

  it('reads the European style: semicolons, decimal commas, separate columns, rows above the table', () => {
    const text = [
      'Account;DE00 1234',
      'Period;November',
      '',
      'Buchungstag;Name;Verwendungszweck;Debit;Credit;Saldo',
      '03.11.2026;ACME;Miete;1.500,00;;8.500,00',
      '15.11.2026;Kunde;Rechnung 7;;2.000,50;10.500,50',
    ].join('\r\n');
    const { statement, layout } = csv(text);
    expect(layout).toMatchObject({ delimiter: ';', skip: 4, dateOrder: 'DMY', decimal: ',', moneyOut: 3, moneyIn: 4, balance: 5 });
    expect(brief(statement?.lines)).toEqual(['2026-11-03 -150000 ACME · Miete', '2026-11-15 200050 Kunde · Rechnung 7']);
    expect(statement?.checked).toBe(true);
  });

  it('reads an amount with a separate debit or credit word, and files without column names', () => {
    const words = csv('Posting Date\tDetails\tType\tAmount\n2026-11-03\tRent\tDR\t500.00\n2026-11-04\tSale\tCR\t20.00').statement;
    expect(brief(words?.lines)).toEqual(['2026-11-03 -50000 Rent', '2026-11-04 2000 Sale']);
    const bare = csv('2026-11-03,-500.00,500.00,"RENT NOV"\n2026-11-04,20.00,520.00,"SALE"').statement;
    expect(brief(bare?.lines)).toEqual(['2026-11-03 -50000 RENT NOV', '2026-11-04 2000 SALE']);
    expect(bare?.checked).toBe(true);
  });

  it('turns a credit card file around when told that spending is a plus', () => {
    const text = 'Date,Description,Amount\n2026-11-03,Fuel,400.00\n2026-11-09,Payment,-400.00';
    expect(brief(csv(text, { ...csv(text).layout, plusIsOut: true }).statement?.lines)).toEqual(['2026-11-03 -40000 Fuel', '2026-11-09 40000 Payment']);
    const owed = csv('Date,Description,Amount,Balance\n2026-11-03,Fuel,400.00,900.00', { ...csv(plain).layout, plusIsOut: true }).statement;
    expect(owed).toMatchObject({ opening: -50000n, closing: { amount: -90000n } });
  });

  it('asks instead of guessing when a file can be read in two ways', () => {
    const dates = csv('Date,Description,Amount\n03/04/2026,a,1.50\n05/04/2026,b,2.50');
    expect(dates).toMatchObject({ statement: null, problem: expect.stringMatching(/day or the month/) });
    expect(csv('Date,Description,Amount\n03/04/2026,a,1.50', { ...dates.layout, dateOrder: 'DMY' }).statement?.lines[0]?.date).toBe('2026-04-03');
    expect(csv('Date,Description,Amount\n2026-04-03,a,"1,234"')).toMatchObject({ statement: null, problem: expect.stringMatching(/point or a comma/) });
    expect(csv('When,What\n2026-04-03,a').problem).toMatch(/Choose the column/);
  });

  it('never leaves a row out silently', () => {
    const head = 'Date,Description,Amount\n2026-11-03,a,1.00\n';
    expect(csv(`${head}Total,,1.00\n`).statement?.notes).toEqual(['One row at the end without a date was left out: Total · 1.00']);
    expect(csv(`${head}??,b,2.00\n2026-11-04,c,3.00`).problem).toMatch(/Row 3 has no date/);
    expect(csv(`${head}2026-11-04,b,12x`).problem).toMatch(/Row 3 has an amount that cannot be read/);
    expect(csv(`${head}2026-11-04,Brought forward,`).statement?.notes).toEqual(['One row without an amount was left out.']);
    expect(csv(`${head}2027-01-04,b,2.00`).problem).toMatch(/in the future/);
  });

  it('refuses columns in which plus and minus do not have one meaning', () => {
    expect(csv('Date,Description,Debit,Credit\n2026-11-03,a,50.00,\n2026-11-04,refund,-10.00,').problem).toMatch(/both plus and minus/);
    expect(csv('Date,Description,Debit,Credit\n2026-11-03,a,-50.00,\n2026-11-04,b,,10.00').statement?.lines.map((l) => l.amount)).toEqual([-5000n, 1000n]);
    expect(csv('Date,Description,Debit,Credit\n2026-11-03,a,5.00,5.00').problem).toMatch(/both money in and money out/);
    expect(csv('Date,Description,Type,Amount\n2026-11-03,a,CR,-5.00\n2026-11-04,b,DR,5.00').problem).toMatch(/called a credit, but its amount is negative/);
  });

  it('handles quotes as spreadsheets write them, and refuses a file that is cut off', () => {
    expect(parseCsv('a,"b ""c""\nd",e\r\n"",f', ',')).toEqual([
      ['a', 'b "c"\nd', 'e'],
      ['', 'f'],
    ]);
    expect(() => parseCsv('a,"b', ',')).toThrow(/never closed/);
    expect(csv('Date,Description,Amount\n2026-11-03,="0012",1.00').statement?.lines[0]?.description).toBe('0012');
    expect(() => csv('just some words\nand more')).toThrow(/does not look like a table/);
  });

  it('survives hostile layouts and content', () => {
    const { layout } = csv(plain);
    for (const bad of [{ date: 150 }, { amount: 150 }, { skip: 900 }, { amount: null }, { amount: 2, moneyIn: 3 }, { delimiter: '|' as const }])
      expect([bad, csv(plain, { ...layout, ...bad })]).toEqual([bad, expect.objectContaining({ statement: null, problem: expect.any(String) })]);
    const long = `Date,Description,Amount\n2026-11-03,${'x '.repeat(50_000)},${'1 '.repeat(50_000)}`;
    expect(csv(long).statement).toBeNull();
  });
});
