import { clean, describeLine, MAX_LINES, tooLong, unreadable } from './file.js';
import { addDays, type DateOrder, type DecimalMark, dateOrderOf, decimalMarkOf, looksLikeDate, writtenAmount, writtenDate } from './numbers.js';
import { oldestFirst, type ReadContext, type Statement, type StatementLine } from './statement.js';

export type Delimiter = ',' | ';' | '\t' | '|';
const DELIMITERS: readonly Delimiter[] = [',', ';', '\t', '|'];

/**
 * Where a bank puts what in its CSV files. Every bank does it differently, so this is
 * guessed, shown to a person with the result, and remembered for the next file.
 * Columns count from 0; null means "not in this file", or "unclear" for the last two.
 */
export interface CsvLayout {
  readonly delimiter: Delimiter;
  /** Rows before the first transaction, including the one with the column names. */
  readonly skip: number;
  readonly date: number | null;
  readonly description: readonly number[];
  readonly amount: number | null;
  /** Says "debit" or "credit" next to an amount without a sign. */
  readonly direction: number | null;
  readonly moneyIn: number | null;
  readonly moneyOut: number | null;
  readonly balance: number | null;
  readonly dateOrder: DateOrder | null;
  readonly decimal: DecimalMark | null;
  /** Some credit card files show spending as a plus. */
  readonly plusIsOut: boolean;
}

export interface CsvReading {
  readonly guessed: CsvLayout;
  readonly layout: CsvLayout;
  readonly columns: readonly string[];
  readonly sample: readonly (readonly string[])[];
  /** What a person has to correct before this file can be read. */
  readonly problem: string | null;
  readonly statement: Statement | null;
}

export function parseCsv(text: string, delimiter: Delimiter, limit = Number.POSITIVE_INFINITY): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  let wasQuoted = false;
  const endCell = () => {
    row.push(cell);
    cell = '';
    wasQuoted = false;
  };
  for (let i = 0; i < text.length && rows.length < limit; i++) {
    const c = text[i] as string;
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') {
        cell += '"';
        i++;
      } else quoted = false;
    } else if (c === '"' && !wasQuoted && !cell.trim()) {
      cell = '';
      quoted = true;
      wasQuoted = true;
    } else if (c === delimiter) endCell();
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      endCell();
      rows.push(row);
      row = [];
    } else cell += c;
  }
  if (quoted) throw unreadable('This file has a quotation mark that is never closed, so it may be cut off. Download it again.');
  if (rows.length < limit && (cell || row.length)) {
    endCell();
    rows.push(row);
  }
  return rows;
}

/** Spreadsheets write ="0012" to keep leading zeros. */
const cellText = (raw: string | undefined) => clean((raw ?? '').slice(0, 2_000).replace(/^\s*="(.*)"\s*$/s, '$1'));
const rowOf = (row: readonly string[]) => row.map(cellText);
const isBlank = (row: readonly string[]) => row.every((c) => !c.trim());

function delimiterOf(text: string): Delimiter {
  const start = text.slice(0, 20_000);
  let best: { delimiter: Delimiter; score: number } | undefined;
  for (const delimiter of DELIMITERS) {
    let rows: string[][];
    try {
      rows = parseCsv(start, delimiter, 40).filter((r) => !isBlank(r));
    } catch {
      continue;
    }
    const counts = new Map<number, number>();
    for (const r of rows) counts.set(r.length, (counts.get(r.length) ?? 0) + 1);
    for (const [width, times] of counts) {
      const score = width < 2 ? 0 : times * Math.min(width, 8);
      if (score > (best?.score ?? 0)) best = { delimiter, score };
    }
  }
  if (!best) throw unreadable('This file does not look like a table of transactions. Choose CSV, OFX, camt.053 or MT940 when downloading from your bank.');
  return best.delimiter;
}

const NAMES: Readonly<Record<'date' | 'description' | 'amount' | 'direction' | 'moneyIn' | 'moneyOut' | 'balance', RegExp>> = {
  date: /^(?:(?:transaction|trans|posting|posted|booking|booked|process(?:ed|ing)?|completed|entry|started|value|effective) ?)?date\b|^(?:datum|fecha|data|buchungstag)\b/,
  description: /descr|narrat|detail|memo|particular|payee|reference|merchant|counterparty|beneficiary|remark|^text$|^name$|verwendungszweck|libell|concepto/,
  amount: /^(?:transaction |net )?amount\b|^(?:value|betrag|montant|importe|bedrag|sum)\b/,
  direction: /^(?:dr ?cr|cr ?dr|debit ?(?:or )?credit|credit ?(?:or )?debit|d ?c|c ?d|indicator|type|transaction type|sign)\b/,
  moneyIn: /^credits?\b|money in|paid in|deposit|amount in|received|^in$/,
  moneyOut: /^debits?\b|money out|paid out|withdraw|amount out|spent|^out$/,
  balance: /balance|^saldo\b|^solde\b/,
};
const nameKey = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

const OUT = /^(?:d|dr|debit|out|withdrawal)$/i;
const IN = /^(?:c|cr|credit|in|deposit)$/i;

/** The best guess at how a file is laid out. A person always sees what came of it before it counts. */
export function guessLayout(text: string): { layout: CsvLayout; columns: string[] } {
  const delimiter = delimiterOf(text);
  const rows = parseCsv(text, delimiter, 60).map(rowOf);
  const find = (row: readonly string[], what: keyof typeof NAMES) => row.findIndex((c) => NAMES[what].test(nameKey(c)));
  const known = (i: number) => (i < 0 ? null : i);
  const width = (from: number) => Math.max(...rows.slice(from).map((r) => r.length), 1);
  const columnsOf = (names: readonly string[], from: number) => Array.from({ length: width(from) }, (_, i) => names[i] || `Column ${i + 1}`);
  const base = { delimiter, dateOrder: null, decimal: null, plusIsOut: false } as const;

  const at = rows.findIndex((r) => find(r, 'date') >= 0 && (['amount', 'moneyIn', 'moneyOut'] as const).some((w) => find(r, w) >= 0) && !r.some(looksLikeDate));
  if (at >= 0) {
    const names = rows[at] as string[];
    const taken = new Set<number>();
    const claim = (what: keyof typeof NAMES, fits: (i: number) => boolean = () => true) => {
      const i = names.findIndex((n, c) => !taken.has(c) && NAMES[what].test(nameKey(n)) && fits(c));
      if (i >= 0) taken.add(i);
      return known(i);
    };
    const below = rows.slice(at + 1).filter((r) => !isBlank(r));
    const values = (i: number) => below.map((r) => r[i] ?? '').filter(Boolean);
    const date = claim('date');
    const balance = claim('balance');
    const direction = claim('direction', (i) => values(i).length > 0 && values(i).every((v) => OUT.test(v) || IN.test(v)));
    const [moneyIn, moneyOut] = [claim('moneyIn'), claim('moneyOut')];
    const amount = moneyIn === null || moneyOut === null ? claim('amount') : null;
    const description = names.flatMap((n, i) => (!taken.has(i) && NAMES.description.test(nameKey(n)) ? [i] : []));
    const split = amount === null;
    return {
      layout: {
        ...base,
        skip: at + 1,
        date,
        description,
        amount,
        direction: split ? null : direction,
        moneyIn: split ? moneyIn : null,
        moneyOut: split ? moneyOut : null,
        balance,
      },
      columns: columnsOf(names, at),
    };
  }
  // No column names: go by what the first row with a date looks like.
  const first = rows.findIndex((r) => r.some(looksLikeDate));
  const row = rows[first] ?? rows[0] ?? [];
  const date = known(row.findIndex(looksLikeDate));
  const money = row.flatMap((c, i) => (i !== date && /\d/.test(c) && !looksLikeDate(c) && (writtenAmount(c, 8, '.') ?? writtenAmount(c, 8, ',')) !== null ? [i] : []));
  const words = row.flatMap((c, i) => (/\p{L}{3}/u.test(c) && i !== date && !money.includes(i) ? [i] : []));
  const layout = {
    ...base,
    skip: Math.max(first, 0),
    date,
    description: words,
    amount: money[0] ?? null,
    direction: null,
    moneyIn: null,
    moneyOut: null,
    balance: money[1] ?? null,
  };
  return { layout, columns: columnsOf([], Math.max(first, 0)) };
}

interface Row {
  readonly number: number;
  readonly date: string;
  readonly amount: bigint;
  readonly balance: bigint | null;
  readonly description: string;
}

/** A problem that a person can solve by choosing other columns. */
class LayoutProblem extends Error {}

export function readCsv(text: string, ctx: ReadContext, chosen?: CsvLayout): CsvReading {
  const guess = guessLayout(text);
  const wanted = chosen ?? guess.layout;
  const rows = parseCsv(text, wanted.delimiter);
  if (rows.length > MAX_LINES + 1_000) throw tooLong();
  const body = rows.slice(wanted.skip).map(rowOf);
  const width = Math.max(...rows.slice(0, 60).map((r) => r.length), 1);
  const named = wanted.delimiter === guess.layout.delimiter ? guess.columns : [];
  const columns = Array.from({ length: Math.min(width, 100) }, (_, i) => named[i] ?? `Column ${i + 1}`);
  const sample = body
    .filter((r) => !isBlank(r))
    .slice(0, 5)
    .map((r) => r.slice(0, 100));

  const column = (i: number | null) => (i === null ? [] : body.map((r) => r[i] ?? '').filter(Boolean));
  const latest = addDays(ctx.today, 1); // banks ahead of UTC are already in tomorrow
  const layout: CsvLayout = {
    ...wanted,
    dateOrder: wanted.dateOrder ?? dateOrderOf(column(wanted.date), latest),
    decimal: wanted.decimal ?? decimalMarkOf([wanted.amount, wanted.moneyIn, wanted.moneyOut, wanted.balance].flatMap(column)),
  };
  try {
    return { guessed: guess.layout, layout, columns, sample, problem: null, statement: statementOf(body, layout, ctx, latest) };
  } catch (err) {
    if (!(err instanceof LayoutProblem)) throw err;
    return { guessed: guess.layout, layout, columns, sample, problem: err.message, statement: null };
  }
}

function statementOf(body: readonly string[][], layout: CsvLayout, ctx: ReadContext, latest: string): Statement {
  if (layout.date === null) throw new LayoutProblem('Choose the column with the date.');
  if (layout.amount === null && layout.moneyIn === null && layout.moneyOut === null)
    throw new LayoutProblem('Choose the column with the amount, or the columns for money in and money out.');
  if (layout.amount !== null && (layout.moneyIn !== null || layout.moneyOut !== null))
    throw new LayoutProblem('Choose either one amount column, or columns for money in and money out, not both.');
  if (!layout.dateOrder) throw new LayoutProblem('The dates in this file can be read in two ways. Choose whether the day or the month comes first.');
  if (!layout.decimal) throw new LayoutProblem('The amounts in this file can be read in two ways. Choose whether a point or a comma comes before the cents.');

  const { rows, left } = readRows(body, layout, ctx, latest);
  if (!rows.length) throw new LayoutProblem('No transactions were found with these columns.');

  const notes: string[] = [];
  if (left.length) notes.push(`${left.length === 1 ? 'One row' : `${left.length} rows`} at the end without a date ${left.length === 1 ? 'was' : 'were'} left out: ${left[0]}`);
  const empty = rows.filter((r) => r.amount === 0n).length;
  if (empty) notes.push(`${empty === 1 ? 'One row' : `${empty} rows`} without an amount ${empty === 1 ? 'was' : 'were'} left out.`);

  const ordered = layout.balance === null ? null : followBalances(rows);
  const flip = layout.plusIsOut ? -1n : 1n;
  const toLine = (r: Row): StatementLine => ({
    date: r.date,
    amount: r.amount * flip,
    description: r.description,
    balanceAfter: ordered && r.balance !== null ? r.balance * flip : undefined,
  });
  const lines = (ordered ?? rows).filter((r) => r.amount !== 0n).map(toLine);
  if (!ordered) oldestFirst(lines);
  const [first, last] = [ordered?.[0], ordered?.at(-1)];
  const days = rows.map((r) => r.date).sort();
  return {
    format: 'csv',
    from: days[0],
    to: days.at(-1),
    ...(first && last ? { opening: ((first.balance as bigint) - first.amount) * flip, closing: { amount: (last.balance as bigint) * flip, on: days.at(-1) as string } } : {}),
    checked: ordered !== null,
    lines,
    notes,
  };
}

function readRows(body: readonly string[][], layout: CsvLayout, ctx: ReadContext, latest: string): { rows: Row[]; left: string[] } {
  const rows: Row[] = [];
  const left: { number: number; text: string }[] = [];
  const decimal = layout.decimal as DecimalMark;
  const signs = { in: new Set<boolean>(), out: new Set<boolean>() };
  for (const [i, cells] of body.entries()) {
    if (isBlank(cells)) continue;
    const number = layout.skip + i + 1;
    const cell = (column: number | null) => (column === null ? '' : (cells[column] ?? ''));
    const date = writtenDate(cell(layout.date), layout.dateOrder);
    if (!date) {
      left.push({ number, text: describeLine(...cells.slice(0, 6)) });
      continue;
    }
    // Totals at the very end are normal. Something unreadable between transactions is not.
    if (left[0]) throw new LayoutProblem(`Row ${left[0].number} has no date that can be read: ${left[0].text}`);
    if (date > latest) throw new LayoutProblem(`Row ${number} is dated ${date}, which is in the future. Check which way round the dates are.`);
    const amountIn = (column: number | null): bigint => {
      const raw = cell(column);
      if (!raw || /^[-–]$/.test(raw)) return 0n;
      const amount = writtenAmount(raw, ctx.exponent, decimal);
      if (amount === null) throw new LayoutProblem(`Row ${number} has an amount that cannot be read: ${raw.slice(0, 60)}`);
      return amount;
    };
    let amount = amountIn(layout.amount);
    if (layout.amount === null) {
      const [incoming, outgoing] = [amountIn(layout.moneyIn), amountIn(layout.moneyOut)];
      if (incoming && outgoing) throw new LayoutProblem(`Row ${number} has both money in and money out.`);
      if (incoming) signs.in.add(incoming < 0n);
      if (outgoing) signs.out.add(outgoing < 0n);
      const size = (n: bigint) => (n < 0n ? -n : n);
      amount = size(incoming) - size(outgoing);
    } else if (layout.direction !== null && amount) {
      const word = cell(layout.direction);
      const out = OUT.test(word);
      if (!out && !IN.test(word)) throw new LayoutProblem(`Row ${number} does not say whether it is a debit or a credit.`);
      if (!out && amount < 0n) throw new LayoutProblem(`Row ${number} is called a credit, but its amount is negative.`);
      if (out && amount > 0n) amount = -amount;
    }
    const raw = cell(layout.balance);
    const balance = layout.balance === null || !raw ? null : writtenAmount(raw, ctx.exponent, decimal);
    if (layout.balance !== null && balance === null)
      throw new LayoutProblem(
        `Row ${number} has ${raw ? `a balance that cannot be read: ${raw.slice(0, 60)}` : 'no balance. Choose "not in this file" for the balance to go on without this check.'}`,
      );
    rows.push({ number, date, amount, balance, description: describeLine(...layout.description.map(cell)) });
  }
  // One column must mean one thing. A refund hidden among debits would otherwise be turned around.
  if (signs.in.size > 1 || signs.out.size > 1)
    throw new LayoutProblem('A column for money in or money out has both plus and minus amounts, so it is not clear which way the money went.');
  return { rows, left: left.map((l) => l.text) };
}

/**
 * Put rows in the order in which the bank's running balance follows from line to line.
 * When it does, every amount was read correctly and no row is missing.
 */
function followBalances(rows: readonly Row[]): Row[] {
  const reversed = [...rows].reverse();
  const daysTurned = (list: readonly Row[]) => {
    const days: Row[][] = [];
    for (const r of list) {
      if (days.at(-1)?.[0]?.date === r.date) days.at(-1)?.push(r);
      else days.push([r]);
    }
    return days.reverse().flat();
  };
  const orders = [[...rows], reversed, daysTurned(rows), daysTurned(reversed)];
  const breakAt = (list: readonly Row[]) => list.findIndex((r, i) => i > 0 && (list[i - 1]?.balance as bigint) + r.amount !== r.balance);
  const found = orders.find((list) => breakAt(list) < 0 && (list[0]?.date as string) <= (list.at(-1)?.date as string));
  if (found) return found;
  const oldest = (rows[0]?.date as string) > (rows.at(-1)?.date as string) ? reversed : orders[0];
  const wrong = oldest?.[breakAt(oldest)];
  throw new LayoutProblem(
    `The balances in this file do not follow from its amounts${wrong ? `, first at row ${wrong.number}` : ''}. A row may be missing, or a column chosen wrongly. Choose "not in this file" for the balance to go on without this check.`,
  );
}
