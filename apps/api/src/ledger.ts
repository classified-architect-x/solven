import { randomUUID } from 'node:crypto';
import { type AccountType, type Direction, getCurrency, type JournalLineInput, money, parseMoney, reversalLines, toDTO, validateJournalLines } from '@solven/core';
import { audit, type RequestMeta } from './audit.js';
import type { Session } from './auth/service.js';
import { type Tx, violatedConstraint } from './db.js';
import { AppError, notFound } from './errors.js';
import { type AccessDeps, inOrganisation } from './organisations/access.js';

/** States in which a transaction's money is set aside but not yet posted. */
export const HOLDING_STATES = ['APPROVED', 'EXECUTING', 'OUTCOME_UNKNOWN'];

/** Turn the database's own ledger rules into clear refusals. */
export function ledgerRefusal(err: unknown): never {
  switch (violatedConstraint(err)) {
    case 'journal_entry_balanced':
      throw new AppError(422, 'UNBALANCED_ENTRY', 'Debits and credits must be equal in every currency.');
    case 'account_not_overdrawn':
      throw new AppError(422, 'INSUFFICIENT_FUNDS', 'This would take an account below zero.');
    case 'ledger_account_open':
      throw new AppError(409, 'ACCOUNT_CLOSED', 'One of these accounts is closed.');
    case 'entry_not_from_the_future':
      throw new AppError(422, 'DATE_IN_FUTURE', 'An entry cannot be dated in the future.');
    default:
      throw err;
  }
}

/** Lock accounts in a fixed order, so that two transactions can never deadlock on them. */
export async function lockAccounts(tx: Tx, orgId: string, ids: readonly string[]) {
  const { rows } = await tx.query<{ id: string; type: AccountType; currency: string; status: 'active' | 'closed'; name: string; created_at: Date }>(
    'select id, type, currency, status, name, created_at from ledger_accounts where org_id = $1 and id = any($2::uuid[]) order by id for no key update',
    [orgId, ids],
  );
  return new Map(rows.map((r) => [r.id, r]));
}

export async function heldFrom(tx: Tx, accountId: string, exceptTransactionId: string | null = null): Promise<bigint> {
  const { rows } = await tx.query<{ held: string }>(
    'select coalesce(sum(amount + fee_limit), 0)::text as held from transactions where source_account_id = $1 and state = any($2) and id is distinct from $3',
    [accountId, HOLDING_STATES, exceptTransactionId],
  );
  return BigInt(rows[0]?.held ?? '0');
}

export async function balanceOf(tx: Tx, accountId: string): Promise<bigint> {
  const { rows } = await tx.query<{ balance: string | null }>('select account_balance($1)::text as balance', [accountId]);
  const balance = rows[0]?.balance;
  if (balance === null || balance === undefined) throw new Error('Ledger balance could not be read.');
  return BigInt(balance);
}

/** Money set aside for approved payments cannot be posted away from under them. */
export async function keepHeldMoney(tx: Tx, accountIds: Iterable<string>): Promise<void> {
  for (const id of new Set(accountIds)) {
    const held = await heldFrom(tx, id);
    if (held > 0n && (await balanceOf(tx, id)) < held) throw new AppError(422, 'FUNDS_HELD', 'This would use money already set aside for an approved payment.');
  }
}

export async function insertEntry(
  tx: Tx,
  e: {
    orgId: string;
    kind: 'manual' | 'transfer' | 'payment' | 'reversal';
    description: string;
    /** Nobody when SOLVEN recorded a confirmed payment by itself. */
    postedBy: string | null;
    lines: readonly JournalLineInput[];
    transactionId?: string;
    reversesId?: string;
    /** The day it really happened, as YYYY-MM-DD, if that was before today. */
    happenedOn?: string | undefined;
  },
): Promise<string> {
  validateJournalLines(e.lines);
  const id = randomUUID();
  await tx.query('insert into journal_entries (id, org_id, kind, description, transaction_id, reverses_id, posted_by, happened_on) values ($1, $2, $3, $4, $5, $6, $7, $8)', [
    id,
    e.orgId,
    e.kind,
    e.description,
    e.transactionId ?? null,
    e.reversesId ?? null,
    e.postedBy,
    e.happenedOn ?? null,
  ]);
  for (const l of [...e.lines].sort((a, b) => (a.accountId < b.accountId ? -1 : 1))) {
    await tx.query('insert into journal_lines (org_id, entry_id, account_id, direction, amount, currency) values ($1, $2, $3, $4, $5, $6)', [
      e.orgId,
      id,
      l.accountId,
      l.direction,
      l.amount.toString(),
      l.currency,
    ]);
  }
  return id;
}

export class LedgerService {
  readonly #deps: AccessDeps;

  constructor(deps: AccessDeps) {
    this.#deps = deps;
  }

  async createAccount(session: Session, orgId: string, a: { code: string; name: string; type: AccountType; currency: string }, meta: RequestMeta): Promise<{ id: string }> {
    getCurrency(a.currency);
    try {
      return await inOrganisation(this.#deps, session, orgId, 'ledger:accounts:manage', async (tx) => {
        const { rows } = await tx.query<{ id: string }>(
          'insert into ledger_accounts (org_id, code, name, type, currency, created_by) values ($1, $2, $3, $4, $5, $6) returning id',
          [orgId, a.code, a.name.trim(), a.type, a.currency, session.userId],
        );
        const { id } = rows[0] as { id: string };
        await audit(tx, meta, { orgId, userId: session.userId, action: 'ledger.account_created', targetType: 'ledger_account', targetId: id, detail: a });
        return { id };
      });
    } catch (err) {
      if (violatedConstraint(err) === 'ledger_accounts_org_id_code_key') throw new AppError(409, 'CODE_IN_USE', 'Another account already uses this code.');
      throw err;
    }
  }

  async closeAccount(session: Session, orgId: string, id: string, meta: RequestMeta): Promise<void> {
    await inOrganisation(this.#deps, session, orgId, 'ledger:accounts:manage', async (tx) => {
      const account = (await lockAccounts(tx, orgId, [id])).get(id);
      if (!account) throw notFound('Account');
      const open = await tx.query(
        `select 1 from transactions where (source_account_id = $1 or destination_account_id = $1) and state not in ('SETTLED', 'FAILED', 'REJECTED', 'BLOCKED', 'CANCELLED') limit 1`,
        [id],
      );
      if ((await balanceOf(tx, id)) !== 0n || open.rowCount)
        throw new AppError(409, 'ACCOUNT_IN_USE', 'Only an account with a zero balance and no open transactions can be closed.');
      await tx.query(`update ledger_accounts set status = 'closed' where id = $1`, [id]);
      await audit(tx, meta, { orgId, userId: session.userId, action: 'ledger.account_closed', targetType: 'ledger_account', targetId: id });
    });
  }

  async accounts(session: Session, orgId: string) {
    return inOrganisation(this.#deps, session, orgId, 'ledger:read', async (tx) => {
      const { rows } = await tx.query<{
        id: string;
        code: string;
        name: string;
        type: AccountType;
        currency: string;
        status: 'active' | 'closed';
        balance: string;
        held: string;
        frozen: boolean;
      }>(
        `select a.id, a.code, a.name, a.type, a.currency, a.status, account_balance(a.id)::text as balance,
                (select coalesce(sum(t.amount + t.fee_limit), 0)::text from transactions t where t.source_account_id = a.id and t.state = any($2)) as held,
                exists (select 1 from execution_freezes f where f.org_id = a.org_id and f.scope = 'account' and f.target_id = a.id::text and f.lifted_at is null) as frozen
         from ledger_accounts a where a.org_id = $1 order by a.code limit 1000`,
        [orgId, HOLDING_STATES],
      );
      return rows.map((r) => {
        const [balance, held] = [BigInt(r.balance), BigInt(r.held)];
        const view = (v: bigint) => toDTO(money(v, r.currency));
        return {
          id: r.id,
          code: r.code,
          name: r.name,
          type: r.type,
          currency: r.currency,
          status: r.status,
          frozen: r.frozen,
          ledgerBalance: view(balance),
          held: view(held),
          available: view(balance - held),
        };
      });
    });
  }

  /** Post an entry by hand, such as an opening balance. */
  async post(
    session: Session,
    orgId: string,
    input: { description: string; happenedOn?: string | undefined; lines: { accountId: string; direction: Direction; amount: string }[] },
    meta: RequestMeta,
  ): Promise<{ id: string }> {
    return inOrganisation(this.#deps, session, orgId, 'ledger:post', async (tx) => {
      const accounts = await lockAccounts(
        tx,
        orgId,
        input.lines.map((l) => l.accountId),
      );
      const lines = input.lines.map((l) => {
        const account = accounts.get(l.accountId);
        if (!account) throw notFound('Account');
        const { amount, currency } = parseMoney(l.amount, account.currency);
        return { accountId: l.accountId, direction: l.direction, amount, currency };
      });
      const id = await insertEntry(tx, { orgId, kind: 'manual', description: input.description.trim(), postedBy: session.userId, happenedOn: input.happenedOn, lines });
      await keepHeldMoney(
        tx,
        lines.map((l) => l.accountId),
      );
      await audit(tx, meta, {
        orgId,
        userId: session.userId,
        action: 'ledger.entry_posted',
        targetType: 'journal_entry',
        targetId: id,
        detail: { description: input.description.trim() },
      });
      return { id };
    }).catch(ledgerRefusal);
  }

  /** The only way to correct a posted entry: an equal and opposite one. */
  async reverse(session: Session, orgId: string, entryId: string, reason: string, meta: RequestMeta): Promise<{ id: string }> {
    return inOrganisation(this.#deps, session, orgId, 'ledger:post', async (tx) => {
      const { rows } = await tx.query<{ kind: string; account_id: string; direction: Direction; amount: string; currency: string }>(
        'select e.kind, l.account_id, l.direction, l.amount::text, l.currency from journal_entries e join journal_lines l on l.entry_id = e.id where e.org_id = $1 and e.id = $2 order by l.id',
        [orgId, entryId],
      );
      const kind = rows[0]?.kind;
      if (!kind) throw notFound('Entry');
      if (kind !== 'manual') throw new AppError(409, 'NOT_REVERSIBLE', 'Only entries posted by hand can be reversed. Correct a payment with a new, opposite transaction.');
      await lockAccounts(
        tx,
        orgId,
        rows.map((r) => r.account_id),
      );
      const lines = reversalLines(rows.map((r) => ({ accountId: r.account_id, direction: r.direction, amount: BigInt(r.amount), currency: r.currency })));
      const id = await insertEntry(tx, { orgId, kind: 'reversal', description: reason.trim(), postedBy: session.userId, reversesId: entryId, lines });
      await keepHeldMoney(
        tx,
        lines.map((l) => l.accountId),
      );
      await audit(tx, meta, {
        orgId,
        userId: session.userId,
        action: 'ledger.entry_reversed',
        targetType: 'journal_entry',
        targetId: entryId,
        detail: { reversalId: id, reason: reason.trim() },
      });
      return { id };
    }).catch((err: unknown) => {
      if (violatedConstraint(err) === 'journal_entries_reverses_id_key') throw new AppError(409, 'ALREADY_REVERSED', 'This entry has already been reversed.');
      return ledgerRefusal(err);
    });
  }

  async entries(session: Session, orgId: string, page: { before?: number | undefined; limit: number; accountId?: string | undefined }) {
    return inOrganisation(this.#deps, session, orgId, 'ledger:read', async (tx) => {
      const { rows } = await tx.query<{
        id: string;
        number: string;
        kind: string;
        description: string;
        transaction_id: string | null;
        reversed: boolean;
        happened_on: string | null;
        posted_at: Date;
        posted_by: string;
        lines: { accountId: string; code: string; name: string; direction: Direction; amount: string; currency: string }[];
      }>(
        `select e.id, e.number::text, e.kind, e.description, e.transaction_id, e.happened_on::text, e.posted_at, coalesce(u.display_name, 'SOLVEN') as posted_by,
                exists (select 1 from journal_entries r where r.reverses_id = e.id) as reversed,
                (select json_agg(json_build_object('accountId', l.account_id, 'code', a.code, 'name', a.name, 'direction', l.direction, 'amount', l.amount::text, 'currency', l.currency) order by l.direction desc, a.code)
                 from journal_lines l join ledger_accounts a on a.id = l.account_id where l.entry_id = e.id) as lines
         from journal_entries e left join users u on u.id = e.posted_by
         where e.org_id = $1 and ($2::bigint is null or e.number < $2) and ($3::uuid is null or exists (select 1 from journal_lines x where x.entry_id = e.id and x.account_id = $3))
         order by e.number desc limit $4`,
        [orgId, page.before ?? null, page.accountId ?? null, page.limit],
      );
      return rows.map((r) => ({
        id: r.id,
        number: Number(r.number),
        kind: r.kind,
        description: r.description,
        transactionId: r.transaction_id,
        reversed: r.reversed,
        happenedOn: r.happened_on,
        postedAt: r.posted_at,
        postedBy: r.posted_by,
        lines: r.lines.map((l) => ({ accountId: l.accountId, code: l.code, name: l.name, direction: l.direction, amount: toDTO(money(BigInt(l.amount), l.currency)) })),
      }));
    });
  }
}
