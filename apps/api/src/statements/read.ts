import { readCamt } from './camt.js';
import { type CsvLayout, type CsvReading, readCsv } from './csv.js';
import { decodeText, formatOf, MAX_LINES, type StatementFormat, tooLong, unreadable } from './file.js';
import { readMt940 } from './mt940.js';
import { addDays } from './numbers.js';
import { readOfx } from './ofx.js';
import type { ReadContext, Statement } from './statement.js';

export interface Reading {
  readonly format: StatementFormat;
  readonly csv: CsvReading | null;
  /** Null when a person first has to say how the file is laid out. */
  readonly statement: Statement | null;
}

const READERS = { ofx: readOfx, 'camt.053': readCamt, mt940: readMt940 } as const;

export function readStatement(bytes: Buffer, ctx: ReadContext, layout?: CsvLayout): Reading {
  const text = decodeText(bytes);
  const format = formatOf(text);
  if (format === 'csv') {
    const csv = readCsv(text, ctx, layout);
    if (csv.statement && csv.statement.lines.length > MAX_LINES) throw tooLong();
    return { format, csv, statement: csv.statement };
  }
  const statement = READERS[format](text, ctx);
  if (statement.lines.length > MAX_LINES) throw tooLong();
  const last = statement.lines.at(-1)?.date;
  if (last && last > addDays(ctx.today, 1)) throw unreadable(`This file has a transaction dated ${last}, which is in the future.`);
  return { format, csv: null, statement };
}
