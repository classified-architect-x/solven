import { describeLine, unreadable } from './file.js';
import { anywhere, type Element, one, parseMarkup, value } from './markup.js';
import { addDays, isoDate, plainAmount } from './numbers.js';
import { combine, oldestFirst, type ReadContext, type Statement, type StatementLine, sum } from './statement.js';

/** Open Financial Exchange, versions 1 and 2: bank and credit card statements. */
export function readOfx(text: string, ctx: ReadContext): Statement {
  const root = parseMarkup(text.slice(text.search(/<OFX>/i)), 'ofx');
  const statements = [...anywhere(root, 'STMTRS'), ...anywhere(root, 'CCSTMTRS')];
  if (!statements.length) throw unreadable('This OFX file holds no bank or credit card statement.');
  return combine(
    statements.map((s) => readOne(s, ctx)),
    ctx,
  );
}

/** Dates are used as the bank wrote them. Moving them to another time zone could change the day. */
const day = (raw: string | undefined) => {
  const m = /^(\d{4})(\d{2})(\d{2})/.exec(raw ?? '');
  return m ? isoDate(Number(m[1]), Number(m[2]), Number(m[3])) : null;
};

function readOne(s: Element, ctx: ReadContext): Statement {
  const account = value(s, 'BANKACCTFROM/ACCTID') ?? value(s, 'CCACCTFROM/ACCTID');
  const list = one(s, 'BANKTRANLIST');
  const lines = anywhere(s, 'STMTTRN').map((t, i): StatementLine => {
    const [date, amount] = [day(value(t, 'DTPOSTED')), plainAmount(value(t, 'TRNAMT'), ctx.exponent)];
    if (date === null || amount === null) throw unreadable(`Transaction ${i + 1} in this file has a date or amount that cannot be read.`);
    const type = value(t, 'TRNTYPE')?.toUpperCase();
    // The standard says which sign each must have. A file that says otherwise cannot be trusted on either.
    if ((type === 'DEBIT' && amount > 0n) || (type === 'CREDIT' && amount < 0n))
      throw unreadable(`Transaction ${i + 1} in this file contradicts itself: the bank calls it a ${type.toLowerCase()}, but its amount has the opposite sign.`);
    const cheque = value(t, 'CHECKNUM');
    return {
      date,
      amount,
      description: describeLine(value(t, 'NAME') ?? value(t, 'PAYEE/NAME'), value(t, 'MEMO'), cheque && `Cheque ${cheque}`),
      bankId: value(t, 'FITID'),
    };
  });
  oldestFirst(lines);
  const [from, to] = [day(value(list, 'DTSTART')), day(value(list, 'DTEND'))];
  const last = lines.at(-1)?.date ?? to;

  // The balance is often today's, even when the lines are last month's. It is used only
  // when it belongs to the end of this period. OFX has no opening balance to compare with.
  const [balance, on] = [plainAmount(value(s, 'LEDGERBAL/BALAMT'), ctx.exponent), day(value(s, 'LEDGERBAL/DTASOF'))];
  const fits = balance !== null && on !== null && to !== null && on <= addDays(to, 1) && (!last || on >= last);
  const notes = balance !== null && !fits ? ['The balance in this file belongs to another day than its lines, so it was not used.'] : [];
  return {
    format: 'ofx',
    account,
    currency: value(s, 'CURDEF')?.toUpperCase(),
    from: from ?? undefined,
    to: to ?? undefined,
    ...(fits ? { closing: { amount: balance, on }, opening: balance - sum(lines) } : {}),
    checked: false,
    lines,
    notes,
  };
}
