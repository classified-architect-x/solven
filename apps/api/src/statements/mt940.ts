import { describeLine, unreadable } from './file.js';
import { isoDate, plainAmount } from './numbers.js';
import { combine, oldestFirst, type ReadContext, type Statement, type StatementLine } from './statement.js';

interface Field {
  readonly tag: string;
  text: string;
}

/** SWIFT MT940. One file holds a message for each account and day, or for each page of one. */
export function readMt940(text: string, ctx: ReadContext): Statement {
  const messages: Field[][] = [];
  let ended = false;
  for (const line of text.split(/\r?\n|\r/)) {
    const m = /^(?:\{.*\})?:(\d{2}[A-Z]?):(.*)$/.exec(line);
    if (m) {
      if (m[1] === '20' || !messages.length) messages.push([]);
      ended = false;
      messages.at(-1)?.push({ tag: m[1] as string, text: m[2] as string });
    } else if (/^-\s*$|^-?\}|^\{/.test(line)) ended = true;
    else {
      // Some banks put lines of their own between two messages.
      const field = ended ? undefined : messages.at(-1)?.at(-1);
      if (field) field.text += `\n${line}`;
    }
  }
  return combine(
    messages.map((m) => readOne(m, ctx)),
    ctx,
  );
}

const bad = () => unreadable('A line in this MT940 file cannot be read, so nothing was imported.');

function balance(fields: readonly Field[], tag: string, ctx: ReadContext) {
  const m = /^([CD])(\d{2})(\d{2})(\d{2})([A-Z]{3})(\d[\d,]*)\s*$/.exec(fields.find((f) => f.tag === `${tag}F` || f.tag === `${tag}M`)?.text ?? '');
  const on = m && isoDate(Number(m[2]), Number(m[3]), Number(m[4]));
  const amount = m && plainAmount(m[6], ctx.exponent);
  if (!m || !on || amount === null) throw unreadable('This MT940 file does not give both an opening and a closing balance, so it cannot be checked.');
  return { amount: m[1] === 'C' ? amount : -amount, on, currency: m[5] as string };
}

function readOne(fields: readonly Field[], ctx: ReadContext): Statement {
  const [opening, closing] = [balance(fields, '60', ctx), balance(fields, '62', ctx)];
  if (opening.currency !== closing.currency) throw bad();
  const lines: StatementLine[] = [];
  for (const [i, f] of fields.entries()) {
    if (f.tag !== '61') continue;
    const next = fields[i + 1];
    lines.push(lineOf(f.text, next?.tag === '86' ? next.text : '', ctx));
  }
  oldestFirst(lines);
  return {
    format: 'mt940',
    account: fields
      .find((f) => f.tag === '25' || f.tag === '25P')
      ?.text.split('\n')[0]
      ?.trim(),
    currency: opening.currency,
    from: lines[0]?.date,
    to: closing.on,
    opening: opening.amount,
    closing,
    checked: true,
    lines,
    notes: [],
  };
}

// Value date, entry date (some banks leave four spaces), direction, funds code, amount, type, reference for us // the bank's reference
const LINE = /^(\d{2})(\d{2})(\d{2})(?:(\d{2})(\d{2})| {4})?(RC|RD|C|D)[A-Z]?(\d[\d,]*)(?:[A-Z][A-Z0-9]{3})?(.*?)(?:\/\/(.*))?$/;

function lineOf(text: string, information: string, ctx: ReadContext): StatementLine {
  const [head = '', ...more] = text.split('\n');
  const m = LINE.exec(head.trim());
  const amount = m && plainAmount(m[7], ctx.exponent);
  if (!m || amount === null) throw bad();
  const [year, month, dayOfMonth] = [Number(m[1]), Number(m[2]), Number(m[3])];
  let date = isoDate(year, month, dayOfMonth);
  if (m[4]) {
    // The entry date has no year. It lies next to the value date, perhaps across New Year.
    const entryMonth = Number(m[4]);
    const entryYear = year + (entryMonth === 1 && month === 12 ? 1 : entryMonth === 12 && month === 1 ? -1 : 0);
    date = isoDate(entryYear, entryMonth, Number(m[5]));
  }
  if (!date) throw bad();
  // RD takes back a debit, so money comes in. RC takes back a credit, so money goes out.
  const incoming = m[6] === 'C' || m[6] === 'RD';
  const reference = (r: string | undefined) => (r && !/^\s*NONREF\s*$/i.test(r) ? r : undefined);
  // Banks put codes such as ?20 or ~20 between the parts of the free text.
  const said = information.replace(/\n/g, '').replace(/[?~]\d{2}/g, ' ');
  return { date, amount: incoming ? amount : -amount, description: describeLine(said, ...more, reference(m[8])), bankId: reference(m[9])?.trim() };
}
