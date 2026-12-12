/** Made-up statement files, written the way banks write each format. */

export interface OfxLine {
  readonly type?: string;
  readonly date: string;
  readonly amount: string;
  readonly id: string;
  readonly name: string;
  readonly memo?: string;
}

const NOVEMBER: readonly OfxLine[] = [
  { type: 'CREDIT', date: '20261105120000[+2:SAST]', amount: '250.00', id: 'A2', name: 'J & K', memo: 'Invoice 7' },
  { type: 'DEBIT', date: '20261103', amount: '-500,00', id: 'A1', name: 'Landlord' },
];

export function ofx(
  over: { close?: boolean; account?: string; currency?: string; start?: string; end?: string; balance?: string; asOf?: string; lines?: readonly OfxLine[] } = {},
): string {
  // Version 1 leaves out the end tags of plain values. Version 2 does not.
  const v = (tag: string, text: string) => `<${tag}>${text}${over.close ? `</${tag}>` : ''}\n`;
  const lines = (over.lines ?? NOVEMBER).map((l) =>
    [
      '<STMTTRN>\n',
      v('TRNTYPE', l.type ?? (l.amount.startsWith('-') ? 'DEBIT' : 'CREDIT')),
      v('DTPOSTED', l.date),
      v('TRNAMT', l.amount),
      v('FITID', l.id),
      v('NAME', l.name),
      v('MEMO', l.memo ?? ''),
      '</STMTTRN>\n',
    ].join(''),
  );
  return [
    'OFXHEADER:100\nDATA:OFXSGML\nVERSION:102\nENCODING:USASCII\nCHARSET:1252\n\n',
    '<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS>',
    v('CURDEF', over.currency ?? 'ZAR'),
    `<BANKACCTFROM>${v('BANKID', '1')}${v('ACCTID', over.account ?? '62001234')}${v('ACCTTYPE', 'CHECKING')}</BANKACCTFROM>`,
    `<BANKTRANLIST>${v('DTSTART', over.start ?? '20261101')}${v('DTEND', over.end ?? '20261130')}${lines.join('')}</BANKTRANLIST>`,
    `<LEDGERBAL>${v('BALAMT', over.balance ?? '750.00')}${v('DTASOF', over.asOf ?? '20261130')}</LEDGERBAL>`,
    '</STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>',
  ].join('');
}

export const camtEntry = (amount: string, side: string, over: { status?: string; date?: string; currency?: string; inner?: string } = {}) =>
  [
    `<Ntry><Amt Ccy="${over.currency ?? 'ZAR'}">${amount}</Amt><CdtDbtInd>${side}</CdtDbtInd>${over.status ?? '<Sts>BOOK</Sts>'}`,
    `<BookgDt><Dt>${over.date ?? '2026-11-03'}</Dt></BookgDt><ValDt><Dt>2026-11-20</Dt></ValDt><AcctSvcrRef>REF-${amount}</AcctSvcrRef>${over.inner ?? ''}</Ntry>`,
  ].join('');
export const camtBalance = (type: string, amount: string, side = 'CRDT', date = '2026-11-03') =>
  `<Bal><Tp><CdOrPrtry><Cd>${type}</Cd></CdOrPrtry></Tp><Amt Ccy="ZAR">${amount}</Amt><CdtDbtInd>${side}</CdtDbtInd><Dt><Dt>${date}</Dt></Dt></Bal>`;
export const camtStatement = (...body: string[]) => `<Stmt><Id>1</Id><Acct><Id><IBAN>GB33BUKB20201555555555</IBAN></Id><Ccy>ZAR</Ccy></Acct>${body.join('')}</Stmt>`;
export const camt = (...statements: string[]) =>
  [
    '<?xml version="1.0" encoding="UTF-8"?><Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.02">',
    `<BkToCstmrStmt><GrpHdr><MsgId>1</MsgId></GrpHdr>${statements.join('')}</BkToCstmrStmt></Document>`,
  ].join('');

export function mt940(lines: readonly string[], over: { from?: string; to?: string; marks?: [string, string] } = {}): string {
  const [opening, closing] = over.marks ?? ['F', 'F'];
  return [
    '{1:F01BANKZAJJAXXX0000000000}{2:I940}{4:',
    ':20:STMT1',
    ':25:62001234',
    ':28C:00021/00001',
    `:60${opening}:${over.from ?? 'C261103ZAR1000,00'}`,
    ...lines,
    `:62${closing}:${over.to ?? 'C261104ZAR745,50'}`,
    '-}',
  ].join('\r\n');
}

/** A CSV file from rows of date, description and cents, with the running balance worked out. */
export function csv(openingCents: number, rows: readonly (readonly [string, string, number])[]): string {
  const text = (cents: number) => `${cents < 0 ? '-' : ''}${Math.trunc(Math.abs(cents) / 100)}.${String(Math.abs(cents) % 100).padStart(2, '0')}`;
  let balance = openingCents;
  const lines = rows.map(([date, description, cents]) => {
    balance += cents;
    return `${date},"${description.replaceAll('"', '""')}",${text(cents)},${text(balance)}`;
  });
  return ['Date,Description,Amount,Balance', ...lines].join('\n');
}
