import { describe, expect, it } from 'vitest';
import { compare, mark, type Stored } from '../src/statements/compare.js';
import { type BankItem, type BookItem, candidatesFor, certainMatches } from '../src/statements/matching.js';
import type { StatementLine } from '../src/statements/statement.js';

const line = (date: string, amount: number, description = 'x', over: Partial<StatementLine> = {}): StatementLine => ({ date, amount: BigInt(amount), description, ...over });
const stored = (lines: readonly StatementLine[], otherFormat = false): Stored[] => mark(lines).map((l) => ({ ...l, otherFormat }));

describe('recognising lines that were imported before', () => {
  it('takes only what is new from files that overlap', () => {
    const november = [line('2026-11-28', -100, 'a'), line('2026-11-30', -200, 'b')];
    const result = compare(mark([...november, line('2026-12-01', -300, 'c')]), stored(november), '2026-11-30');
    expect(result).toMatchObject({ known: 2, suspected: [], fresh: [{ description: 'c' }] });
  });

  it('keeps two equal purchases on one day apart, however the files are cut', () => {
    const coffee = line('2026-11-28', -350, 'Coffee');
    expect(compare(mark([coffee, coffee]), [], null).fresh).toHaveLength(2);
    expect(compare(mark([coffee, coffee]), stored([coffee]), '2026-11-28')).toMatchObject({ known: 1, fresh: [{ occurrence: 2 }], suspected: [] });
    const [first, second] = [line('2026-11-28', -350, 'Coffee', { balanceAfter: 1000n }), line('2026-11-28', -350, 'Coffee', { balanceAfter: 650n })];
    expect(compare(mark([second]), stored([first]), '2026-11-27').fresh).toHaveLength(1);
  });

  it("trusts the bank's own numbers only together with the date and amount", () => {
    const numbered = (id: string, date: string, amount: number, text = 'x') => line(date, amount, text, { bankId: id });
    const before = stored([numbered('1', '2026-11-01', -100, 'Rent'), numbered('2', '2026-11-02', -200, 'Fee')]);
    // Some banks start counting again in every file.
    expect(compare(mark([numbered('1', '2026-12-01', -900), numbered('2', '2026-12-02', -800)]), before, '2026-11-30').fresh).toHaveLength(2);
    // With its number, a line stays the same line when the bank rewords it.
    expect(compare(mark([numbered('1', '2026-11-01', -100, 'RENT NOV'), numbered('2', '2026-11-02', -200, 'FEE')]), before, '2026-11-30').known).toBe(2);
  });

  it('does not trust numbers that repeat or say nothing', () => {
    for (const ids of [
      ['7', '7'],
      ['unknown', '8'],
      ['0', '1'],
      ['', '1'],
    ]) {
      const lines = ids.map((bankId, i) => line('2026-11-01', -100, `purchase ${i}`, { bankId }));
      expect(new Set(mark(lines).map((l) => l.fingerprint)).size).toBe(2);
      expect(mark(lines)[0]?.fingerprint).toBe(mark([line('2026-11-01', -100, 'PURCHASE 0')])[0]?.fingerprint);
    }
  });

  it('asks about a line that has the date and amount of an earlier one but other words', () => {
    const before = stored([line('2026-11-10', -100, 'POS 4411 SHOP'), line('2026-11-20', -100, 'POS 4411 SHOP')]);
    const after = mark([line('2026-11-11', -100, 'Shop, town'), line('2026-11-11', -100, 'Shop, city'), line('2026-11-25', -100, 'Shop')]);
    const result = compare(after, before, '2026-11-30');
    expect(result.suspected.map((s) => [s.line.description, s.like.date])).toEqual([['Shop, town', '2026-11-10']]);
    expect(result.fresh).toHaveLength(2);
    // After the period that was covered, the same kind of file can only bring something new.
    const later = mark([line('2026-11-11', -100, 'Shop')]);
    expect(compare(later, before, '2026-11-10').suspected).toHaveLength(0);
    // Another kind of file may give the same line a later day.
    expect(compare(later, stored([line('2026-11-10', -100, 'POS 4411 SHOP')], true), '2026-11-10').suspected).toHaveLength(1);
  });
});

describe('matching the bank with the ledger', () => {
  let next = 0;
  const bank = (date: string, amount: number, description = '', opening = false): BankItem => ({ id: `s${next++}`, date, amount: BigInt(amount), description, opening });
  const book = (date: string, amount: number, over: Partial<BookItem> = {}): BookItem => {
    const id = `l${next++}`;
    return { id, entryId: `e-${id}`, reversesEntryId: null, date, amount: BigInt(amount), references: [], ...over };
  };

  it('pairs equal amounts that are near in time and have no rival', () => {
    const [a, b] = [bank('2026-11-03', -500), bank('2026-11-10', 250)];
    const [x, y] = [book('2026-11-05', -500), book('2026-11-01', 250)];
    expect(certainMatches([a, b], [x, y])).toEqual([{ bank: [a.id], book: [x.id] }]);
    expect(candidatesFor([b], [x, y]).get(b.id)).toEqual([y]);
    expect(certainMatches([bank('2026-11-03', 90)], [book('2026-11-11', 90)])).toEqual([]);
    expect(certainMatches([bank('2026-11-03', 90)], [book('2026-11-10', 90)])).toHaveLength(1);
    // The same rent a month later is no rival.
    expect(certainMatches([bank('2026-11-03', 90)], [book('2026-11-05', 90), book('2026-12-05', 90)])).toHaveLength(1);
  });

  it('never pairs different amounts or directions', () => {
    expect(certainMatches([bank('2026-11-03', -500), bank('2026-11-03', 700)], [book('2026-11-03', 500), book('2026-11-03', -501), book('2026-11-03', 701)])).toEqual([]);
  });

  it('leaves it to a person when either side has a second partner', () => {
    expect(certainMatches([bank('2026-11-03', -500)], [book('2026-11-02', -500), book('2026-11-04', -500)])).toEqual([]);
    expect(certainMatches([bank('2026-11-03', -500), bank('2026-11-04', -500)], [book('2026-11-02', -500)])).toEqual([]);
  });

  it('uses a payment reference to choose between equal amounts, but only a telling one', () => {
    const [a, b] = [bank('2026-11-03', -500, 'PMT INV/2026-001 THANKS'), bank('2026-11-04', -500, 'Transfer')];
    const [x, y] = [book('2026-11-04', -500, { references: ['inv 2026 001'] }), book('2026-11-03', -500, { references: ['Rent'] })];
    expect(certainMatches([a, b], [x, y])).toEqual([
      { bank: [a.id], book: [x.id] },
      { bank: [b.id], book: [y.id] },
    ]);
    const vague = [book('2026-11-04', -500, { references: ['transfer'] }), book('2026-11-03', -500, { references: ['PMT'] })];
    expect(certainMatches([a, b], vague)).toEqual([]);
  });

  it('clears an entry together with its reversal', () => {
    const wrong = book('2026-11-03', -500, { entryId: 'wrong' });
    const reversal = book('2026-11-20', 500, { reversesEntryId: 'wrong' });
    expect(certainMatches([], [wrong, reversal])).toEqual([{ bank: [], book: [wrong.id, reversal.id] }]);
    expect(certainMatches([], [reversal])).toEqual([]);
    // Two lines of one entry on this account: each goes with its own opposite.
    const [a, b] = [book('2026-11-03', -500, { entryId: 'two' }), book('2026-11-03', -20, { entryId: 'two' })];
    const [notB, notA] = [book('2026-11-20', 20, { reversesEntryId: 'two' }), book('2026-11-20', 500, { reversesEntryId: 'two' })];
    expect(certainMatches([], [a, b, notB, notA]).map((m) => m.book)).toEqual([
      [b.id, notB.id],
      [a.id, notA.id],
    ]);
  });

  it('explains the opening balance by what was recorded before it, or by one equal entry', () => {
    const opening = bank('2026-11-01', 1000, '', true);
    const earlier = [book('2026-10-01', 1500), book('2026-10-15', -500)];
    const later = book('2026-11-20', -70);
    expect(certainMatches([opening], [...earlier, later])).toEqual([{ bank: [opening.id], book: earlier.map((b) => b.id) }]);
    const typedLater = book('2026-12-12', 1000);
    expect(certainMatches([opening], [typedLater, later])).toEqual([{ bank: [opening.id], book: [typedLater.id] }]);
    expect(certainMatches([opening], [typedLater, book('2026-12-11', 1000)])).toEqual([]);
  });

  it('stays quick with thousands of equal amounts', () => {
    const start = performance.now();
    const many = Array.from({ length: 5000 }, () => bank('2026-11-03', -500));
    const others = Array.from({ length: 5000 }, () => book('2026-11-03', -500));
    expect(certainMatches(many, others)).toEqual([]);
    expect(performance.now() - start).toBeLessThan(1000);
  });
});
