import { AppError } from '../errors.js';

export const MAX_FILE_BYTES = 3 * 1024 * 1024;
export const MAX_LINES = 20_000;
const MAX_TEXT = 500;

/** The file cannot be read with certainty, or contradicts itself. Nothing is stored from such a file. */
export const unreadable = (message: string) => new AppError(422, 'STATEMENT_UNREADABLE', message);

export const tooLong = () => unreadable(`This file has more than ${MAX_LINES.toLocaleString('en')} lines. Choose a shorter period.`);

const ADVICE = 'Download it again from your bank as CSV, OFX, camt.053 or MT940.';
const NOT_TEXT: readonly [string, string][] = [
  ['%PDF', `This is a PDF, which is made for printing. ${ADVICE}`],
  ['PK\x03\x04', `This is an Excel workbook or a ZIP file. ${ADVICE}`],
  ['\xd0\xcf\x11\xe0', `This is an old Excel workbook. ${ADVICE}`],
];

export function decodeText(bytes: Buffer): string {
  if (bytes.length === 0) throw unreadable('This file is empty.');
  if (bytes.length > MAX_FILE_BYTES) throw unreadable('This file is larger than 3 MB. Choose a shorter period.');
  const start = bytes.toString('latin1', 0, 4);
  const other = NOT_TEXT.find(([prefix]) => start === prefix);
  if (other) throw unreadable(other[1]);
  const encoding = start.startsWith('\xff\xfe') ? 'utf-16le' : start.startsWith('\xfe\xff') ? 'utf-16be' : 'utf-8';
  let text: string;
  try {
    text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch {
    // Older bank systems still write the Western European Windows character set.
    text = new TextDecoder('windows-1252').decode(bytes);
  }
  if (text.includes('\0')) throw unreadable(`This is not a text file. ${ADVICE}`);
  return text;
}

export type FileFormat = 'csv' | 'ofx' | 'camt.053' | 'mt940';
/** "bank": read directly from a connected bank, not from a file. */
export type StatementFormat = FileFormat | 'bank';

export function formatOf(text: string): FileFormat {
  const start = text.slice(0, 8_000);
  if (/<OFX>/i.test(start)) return 'ofx';
  if (/<(?:\w+:)?BkToCstmrStmt[\s>]/.test(start)) return 'camt.053';
  if (/<(?:\w+:)?BkToCstmr(?:AcctRpt|DbtCdtNtfctn)[\s>]/.test(start))
    throw unreadable('This is a report for part of a day, not a statement. Download the statement (camt.053) instead.');
  if (/^:60[FM]:/m.test(start)) return 'mt940';
  if (/^:(?:34F|13D?):/m.test(start)) throw unreadable('This is an MT942 report for part of a day, not a statement. Download the statement (MT940) instead.');
  if (/^\s*!(?:Type|Account|Option)/i.test(start)) throw unreadable(`This is a QIF file, which does not say which way round its dates are. ${ADVICE}`);
  if (/^\s*</.test(start)) throw unreadable(`This looks like a web page or another kind of XML file, not a statement. ${ADVICE}`);
  return 'csv';
}

/**
 * Text from a statement is written by banks and by strangers who pay. Invisible
 * characters, which can make text read differently from what it is, are removed.
 */
export function clean(text: string): string {
  return text
    .normalize('NFC')
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, ' ')
    .trim()
    .slice(0, MAX_TEXT)
    .replace(/\p{Cs}/gu, ''); // half a character, if the cut fell inside one
}

/** One description out of several fields, without saying the same thing twice. */
export function describeLine(...parts: (string | undefined)[]): string {
  const kept: string[] = [];
  for (const part of parts.map((p) => clean(p ?? ''))) {
    if (part && !kept.some((k) => k.toLowerCase().includes(part.toLowerCase()))) kept.push(part);
  }
  return clean(kept.join(' · ')) || 'No description';
}
