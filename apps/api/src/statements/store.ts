import { randomUUID } from 'node:crypto';
import type { MoneyDTO } from '@solven/core';
import type { Tx } from '../db.js';
import { HOLDING_STATES } from '../ledger.js';
import type { Stored } from './compare.js';
import type { StatementFormat } from './file.js';
import type { BankItem, BookItem, Match } from './matching.js';

// Debits add to an account we own and take from a debt. Counted this way, a ledger
// account moves exactly as its bank statement does, also for a credit card.
const SIGNED = `case l.direction when 'DEBIT' then l.amount else -l.amount end`;
const HAPPENED = `coalesce(e.happened_on, (e.posted_at at time zone 'utc')::date)`;

export type MatchedHow = 'automatic' | 'manual' | 'recorded';
export interface BookLine extends BookItem {
  readonly number: number;
  readonly description: string;
}

export async function storedLines(tx: Tx, orgId: string, accountId: string, format: string, from: string, to: string): Promise<Stored[]> {
  const { rows } = await tx.query<{ fingerprint: string; occurrence: number; date: string; amount: string; description: string; other_format: boolean }>(
    `select l.fingerprint, l.occurrence, l.happened_on::text as date, l.amount::text, l.description, s.format <> $5 as other_format
     from statement_lines l join statements s on s.id = l.statement_id
     where l.org_id = $1 and l.ledger_account_id = $2 and l.kind = 'line' and l.happened_on between $3 and $4`,
    [orgId, accountId, from, to, format],
  );
  return rows.map((r) => ({
    fingerprint: r.fingerprint,
    occurrence: r.occurrence,
    date: r.date,
    amount: BigInt(r.amount),
    description: r.description,
    otherFormat: r.other_format,
  }));
}

/** Bank lines that nothing in the ledger explains yet, oldest first. */
export async function openBankLines(tx: Tx, orgId: string, accountId: string, only: readonly string[] | null = null): Promise<BankItem[]> {
  const { rows } = await tx.query<{ id: string; date: string; amount: string; description: string; opening: boolean }>(
    `select id::text, happened_on::text as date, amount::text, description, kind = 'opening' as opening from statement_lines
     where org_id = $1 and ledger_account_id = $2 and match_id is null and ($3::bigint[] is null or id = any($3))
     order by happened_on, kind desc, id`,
    [orgId, accountId, only],
  );
  return rows.map((r) => ({ ...r, amount: BigInt(r.amount) }));
}

/** Ledger lines of the account that no statement shows yet, oldest first. */
export async function openBookLines(tx: Tx, orgId: string, accountId: string, only: readonly string[] | null = null): Promise<BookLine[]> {
  const { rows } = await tx.query<{
    id: string;
    entry_id: string;
    reverses_id: string | null;
    number: string;
    description: string;
    date: string;
    amount: string;
    reference: string | null;
    provider_reference: string | null;
  }>(
    `select l.id::text, e.id as entry_id, e.reverses_id, e.number::text, e.description, ${HAPPENED}::text as date, (${SIGNED})::text as amount, t.reference, t.provider_reference
     from journal_lines l join journal_entries e on e.id = l.entry_id left join transactions t on t.id = e.transaction_id
     where l.org_id = $1 and l.account_id = $2 and ($3::bigint[] is null or l.id = any($3))
       and not exists (select 1 from statement_match_entries m where m.journal_line_id = l.id)
     order by ${HAPPENED}, l.id`,
    [orgId, accountId, only],
  );
  return rows.map((r) => ({
    id: r.id,
    entryId: r.entry_id,
    reversesEntryId: r.reverses_id,
    number: Number(r.number),
    description: r.description,
    date: r.date,
    amount: BigInt(r.amount),
    references: [r.reference, r.provider_reference].filter((x) => x !== null),
  }));
}

/** Payments from this account that are approved or under way, by their amount. */
export async function openPayments(tx: Tx, orgId: string, accountId: string): Promise<Map<string, { id: string; reference: string }>> {
  const { rows } = await tx.query<{ id: string; reference: string; amount: string }>(
    `select id, reference, amount::text from transactions where org_id = $1 and source_account_id = $2 and state = any($3) order by created_at limit 1000`,
    [orgId, accountId, HOLDING_STATES],
  );
  return new Map(rows.map((r) => [r.amount, { id: r.id, reference: r.reference }]));
}

/** Newest first. */
export async function importsOf(tx: Tx, orgId: string, accountId: string) {
  const { rows } = await tx.query<{
    id: string;
    file_name: string;
    format: StatementFormat;
    starts_on: string;
    ends_on: string;
    closing: string | null;
    closing_on: string | null;
    checked: boolean;
    added: number;
    imported_by: string;
    imported_at: Date;
  }>(
    `select s.id, s.file_name, s.format, s.starts_on::text, s.ends_on::text, s.closing::text, s.closing_on::text, s.checked, s.added, coalesce(u.display_name, 'SOLVEN') as imported_by, s.imported_at
     from statements s left join users u on u.id = s.imported_by where s.org_id = $1 and s.ledger_account_id = $2 order by s.imported_at desc limit 500`,
    [orgId, accountId],
  );
  return rows;
}

/** The last balance the bank stated, whichever file it came in. */
export async function newestBalance(tx: Tx, orgId: string, accountId: string): Promise<{ amount: bigint; on: string } | null> {
  const { rows } = await tx.query<{ closing: string; closing_on: string }>(
    `select closing::text, closing_on::text from statements where org_id = $1 and ledger_account_id = $2 and closing is not null
     order by closing_on desc, imported_at desc limit 1`,
    [orgId, accountId],
  );
  return rows[0] ? { amount: BigInt(rows[0].closing), on: rows[0].closing_on } : null;
}

export async function saveMatches(tx: Tx, orgId: string, accountId: string, userId: string | null, how: MatchedHow, matches: readonly Match[]): Promise<string[]> {
  if (!matches.length) return [];
  const ids = matches.map(() => randomUUID());
  const pairs = (which: 'bank' | 'book') => {
    const found = matches.flatMap((m, i) => m[which].map((line) => ({ line, match: ids[i] as string })));
    return [found.map((p) => p.line), found.map((p) => p.match)];
  };
  await tx.query('insert into statement_matches (id, org_id, ledger_account_id, how, matched_by) select x, $2, $3, $4, $5 from unnest($1::uuid[]) x', [
    ids,
    orgId,
    accountId,
    how,
    userId,
  ]);
  await tx.query('update statement_lines l set match_id = p.match from unnest($1::bigint[], $2::uuid[]) as p(line, match) where l.id = p.line', pairs('bank'));
  await tx.query('insert into statement_match_entries (journal_line_id, org_id, match_id) select p.line, $3, p.match from unnest($1::bigint[], $2::uuid[]) as p(line, match)', [
    ...pairs('book'),
    orgId,
  ]);
  return ids;
}

export async function undoMatches(tx: Tx, orgId: string, ids: readonly string[], userId: string): Promise<void> {
  if (!ids.length) return;
  await tx.query('update statement_lines set match_id = null where org_id = $1 and match_id = any($2::uuid[])', [orgId, ids]);
  await tx.query('delete from statement_match_entries where org_id = $1 and match_id = any($2::uuid[])', [orgId, ids]);
  await tx.query('update statement_matches set undone_by = $3, undone_at = now() where org_id = $1 and id = any($2::uuid[])', [orgId, ids, userId]);
}

export async function recentMatches(tx: Tx, orgId: string, accountId: string, dto: (n: string) => MoneyDTO) {
  type Side = { date: string; description: string; amount: string; number?: number }[] | null;
  const { rows } = await tx.query<{ id: string; how: MatchedHow; matched_by: string; matched_at: Date; bank: Side; book: Side }>(
    `select m.id, m.how, coalesce(u.display_name, 'SOLVEN') as matched_by, m.matched_at,
            (select json_agg(json_build_object('date', l.happened_on, 'description', l.description, 'amount', l.amount::text) order by l.id) from statement_lines l where l.match_id = m.id) as bank,
            (select json_agg(json_build_object('date', ${HAPPENED}, 'description', e.description, 'amount', (${SIGNED})::text, 'number', e.number) order by l.id)
             from statement_match_entries x join journal_lines l on l.id = x.journal_line_id join journal_entries e on e.id = l.entry_id where x.match_id = m.id) as book
     from statement_matches m left join users u on u.id = m.matched_by
     where m.org_id = $1 and m.ledger_account_id = $2 and m.undone_at is null order by m.matched_at desc, m.id limit 100`,
    [orgId, accountId],
  );
  return rows.map((r) => ({
    id: r.id,
    how: r.how,
    by: r.matched_by,
    at: r.matched_at.toISOString(),
    bank: (r.bank ?? []).map((l) => ({ date: l.date, description: l.description, amount: dto(l.amount) })),
    ledger: (r.book ?? []).map((l) => ({ date: l.date, description: l.description, amount: dto(l.amount), entryNumber: l.number as number })),
  }));
}
