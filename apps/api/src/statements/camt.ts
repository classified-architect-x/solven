import { describeLine, unreadable } from './file.js';
import { all, anywhere, type Element, parseMarkup, value } from './markup.js';
import { plainAmount, writtenDate } from './numbers.js';
import { combine, oldestFirst, type ReadContext, type Statement, type StatementLine } from './statement.js';

/** ISO 20022 camt.053, all versions: what a bank tells a company has been booked. */
export function readCamt(text: string, ctx: ReadContext): Statement {
  const statements = anywhere(parseMarkup(text, 'xml'), 'Stmt');
  return combine(
    statements.map((s) => readOne(s, ctx)),
    ctx,
  );
}

const day = (e: Element | undefined, path: string) => writtenDate((value(e, `${path}/Dt`) ?? value(e, `${path}/DtTm`) ?? '').slice(0, 10), null);

/** Amounts carry no sign of their own. Which way the money went stands next to them. */
function signed(e: Element, ctx: ReadContext): bigint {
  const currency = all(e, 'Amt')[0]?.attributes.Ccy;
  if (currency && currency !== ctx.currency) throw unreadable(`This statement has an amount in ${currency}, but the account in SOLVEN is in ${ctx.currency}.`);
  const [amount, direction] = [plainAmount(value(e, 'Amt'), ctx.exponent), value(e, 'CdtDbtInd')];
  if (amount === null || amount < 0n || (direction !== 'CRDT' && direction !== 'DBIT')) throw unreadable('An amount in this file cannot be read.');
  return direction === 'CRDT' ? amount : -amount;
}

function readOne(s: Element, ctx: ReadContext): Statement {
  const balances = all(s, 'Bal').map((b) => ({ type: value(b, 'Tp/CdOrPrtry/Cd'), amount: () => signed(b, ctx), on: day(b, 'Dt') }));
  const balance = (...types: string[]) => types.flatMap((t) => balances.filter((b) => b.type === t))[0];
  // A statement in several pages uses interim balances between them.
  const interim = balances.filter((b) => b.type === 'ITBD');
  const opening = balance('OPBD', 'PRCD') ?? interim[0];
  const closing = balance('CLBD') ?? interim.at(-1);
  if (!opening || !closing?.on || opening === closing) throw unreadable('This camt.053 file does not give both an opening and a closing balance, so it cannot be checked.');

  let pending = 0;
  const lines: StatementLine[] = [];
  for (const e of all(s, 'Ntry')) {
    if ((value(e, 'Sts/Cd') ?? value(e, 'Sts') ?? 'BOOK') !== 'BOOK') {
      pending++;
      continue;
    }
    const amount = signed(e, ctx);
    const date = day(e, 'BookgDt') ?? day(e, 'ValDt');
    if (!date) throw unreadable('An entry in this file has no date that can be read.');
    lines.push({ date, amount, description: descriptionOf(e, amount), bankId: value(e, 'AcctSvcrRef') ?? value(e, 'NtryRef') });
  }
  oldestFirst(lines);
  return {
    format: 'camt.053',
    account: value(s, 'Acct/Id/IBAN') ?? value(s, 'Acct/Id/Othr/Id'),
    currency: value(s, 'Acct/Ccy'),
    from: writtenDate((value(s, 'FrToDt/FrDtTm') ?? '').slice(0, 10), null) ?? undefined,
    to: writtenDate((value(s, 'FrToDt/ToDtTm') ?? '').slice(0, 10), null) ?? undefined,
    opening: opening.amount(),
    closing: { amount: closing.amount(), on: closing.on },
    checked: true,
    lines,
    notes: pending ? ['Entries that the bank has not booked yet were left out.'] : [],
  };
}

function descriptionOf(entry: Element, amount: bigint): string {
  const details = all(entry, 'NtryDtls/TxDtls');
  const first = details[0];
  const party = amount > 0n ? 'Dbtr' : 'Cdtr';
  const name = value(first, `RltdPties/${party}/Nm`) ?? value(first, `RltdPties/${party}/Pty/Nm`);
  const said = all(first, 'RmtInf/Ustrd')
    .slice(0, 20)
    .map((u) => u.text);
  return describeLine(details.length > 1 ? `${details.length} payments together` : undefined, name, ...said, value(entry, 'AddtlNtryInf'));
}
