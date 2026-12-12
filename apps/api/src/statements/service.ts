import { createHash, randomUUID } from 'node:crypto';
import { type AccountType, getCurrency, listCurrencies, money, toDTO } from '@solven/core';
import { audit, type RequestMeta } from '../audit.js';
import type { Session } from '../auth/service.js';
import { type Tx, violatedConstraint } from '../db.js';
import { AppError, notFound } from '../errors.js';
import { insertEntry, keepHeldMoney, ledgerRefusal, lockAccounts } from '../ledger.js';
import { type AccessDeps, inOrganisation } from '../organisations/access.js';
import { envelopeKeyId, type Keyring, open, seal, secretContext } from '../security/envelope.js';
import { type Comparison, compare, mark } from './compare.js';
import type { CsvLayout } from './csv.js';
import { clean, unreadable } from './file.js';
import { candidatesFor, certainMatches, type Match } from './matching.js';
import { addDays } from './numbers.js';
import { type Reading, readStatement } from './read.js';
import { hint, type ReadContext, type Statement, sameBankAccount, sum } from './statement.js';
import { importsOf, newestBalance, openBankLines, openBookLines, openPayments, recentMatches, saveMatches, storedLines, undoMatches } from './store.js';

export interface StatementFile {
  readonly name: string;
  /** The file itself, in base64. */
  readonly content: string;
  /** How a CSV file is laid out. Without it, SOLVEN uses what worked last time, or guesses. */
  readonly layout?: CsvLayout | undefined;
}

interface Account {
  readonly id: string;
  readonly name: string;
  readonly currency: string;
  readonly bankAccount: string | undefined;
  readonly remembered: { columns: string[]; skip: number; layout: CsvLayout } | null;
  /** Read directly from a connected bank, so files would only bring the same lines in other words. */
  readonly fed: boolean;
  /** The period covered so far, and whether it began with a balance from the bank. */
  readonly history: { hasOpening: boolean; from: string; to: string } | null;
}

interface Plan {
  readonly statement: Statement;
  readonly comparison: Comparison;
  readonly from: string;
  readonly to: string;
  /** What would be missing or doubled afterwards. Null when the bank gives no balance. */
  readonly gapAfter: bigint | null;
}

export interface Kept {
  readonly id: string;
  readonly added: number;
  readonly known: number;
  readonly leftOut: number;
  readonly matched: number;
}
export type BankOutcome =
  | ({ readonly outcome: 'kept' } & Kept)
  | { readonly outcome: 'nothing_new' }
  /** The bank no longer shows lines that it showed before. */
  | { readonly outcome: 'history_changed'; readonly missing: number };

const SHOWN = 300;
/** Asked again each time, because banks post some lines late. */
const OVERLAP_DAYS = 14;
const isFiat = (code: string | undefined) => code !== undefined && getCurrency(code).kind === 'fiat';
/** Ordinary currencies, and the test money that stands in for them. */
const CURRENCIES = listCurrencies()
  .filter((c) => isFiat(c.code) || isFiat(c.standsFor))
  .map((c) => c.code);

/**
 * Compares what the bank says with what the ledger says. Importing a statement moves
 * no money and posts nothing: it only adds evidence. The ledger changes when a person
 * decides to record a line, through the same rules as any entry posted by hand.
 */
export class StatementService {
  readonly #deps: AccessDeps;
  readonly #keyring: Keyring;

  constructor(deps: AccessDeps, keyring: Keyring) {
    this.#deps = deps;
    this.#keyring = keyring;
  }

  async list(session: Session, orgId: string) {
    return inOrganisation(this.#deps, session, orgId, 'ledger:read', async (tx) => {
      const { rows } = await tx.query<{
        id: string;
        code: string;
        name: string;
        currency: string;
        status: 'active' | 'closed';
        hint: string | null;
        imports: number;
        covered_to: string | null;
        gap: string | null;
        open_lines: number;
        overdue: number;
        fed: boolean;
      }>(
        `select a.id, a.code, a.name, a.currency, a.status, sa.account_hint as hint, s.imports, s.covered_to::text, statement_gap(a.id)::text as gap,
                (select count(*)::int from statement_lines l where l.ledger_account_id = a.id and l.match_id is null) as open_lines,
                (select count(*)::int from entries_not_on_statement(a.id)) as overdue,
                exists (select 1 from bank_feeds b where b.ledger_account_id = a.id and b.status = 'active') as fed
         from ledger_accounts a left join statement_accounts sa on sa.ledger_account_id = a.id
         cross join lateral (select count(*)::int as imports, max(x.ends_on) as covered_to from statements x where x.ledger_account_id = a.id) s
         where a.org_id = $1 and a.type in ('ASSET', 'LIABILITY') and a.currency = any($2) and (a.status = 'active' or s.imports > 0)
         order by a.code limit 1000`,
        [orgId, CURRENCIES],
      );
      return rows.map((r) => ({
        id: r.id,
        code: r.code,
        name: r.name,
        currency: r.currency,
        status: r.status,
        bankAccount: r.hint,
        imports: r.imports,
        coveredTo: r.covered_to,
        gap: r.gap === null ? null : toDTO(money(BigInt(r.gap), r.currency)),
        openLines: r.open_lines,
        overdueEntries: r.overdue,
        readFromBank: r.fed,
      }));
    });
  }

  async detail(session: Session, orgId: string, id: string) {
    return inOrganisation(this.#deps, session, orgId, 'ledger:read', async (tx) => {
      const account = await this.#account(tx, orgId, id);
      const dto = (n: bigint | string) => toDTO(money(BigInt(n), account.currency));
      const bank = await openBankLines(tx, orgId, id);
      const book = await openBookLines(tx, orgId, id);
      const balance = await newestBalance(tx, orgId, id);
      const { rows } = await tx.query<{ ledger: string; gap: string | null; later: string; overdue: string[] }>(
        `select coalesce((select debits - credits from account_balances where account_id = $1), 0)::text as ledger, statement_gap($1)::text as gap,
                coalesce((select sum(amount) from statement_lines where ledger_account_id = $1 and happened_on > $2), 0)::text as later,
                array(select x::text from entries_not_on_statement($1) x) as overdue`,
        [id, balance?.on ?? null],
      );
      const totals = rows[0] as (typeof rows)[0];
      const overdue = new Set(totals.overdue);
      const payments = await openPayments(tx, orgId, id);
      const shown = bank.slice(0, SHOWN);
      const candidates = candidatesFor(shown, book);
      const imports = await importsOf(tx, orgId, id);
      return {
        account: { id, name: account.name, currency: account.currency, bankAccount: account.bankAccount ? hint(account.bankAccount) : null },
        covered: account.history && { from: account.history.from, to: account.history.to },
        // Without a balance to begin with, a later one has nothing to be compared with.
        bankBalance: totals.gap === null || !balance ? null : { amount: dto(balance.amount), on: balance.on, later: dto(totals.later) },
        ledgerBalance: dto(totals.ledger),
        gap: totals.gap === null ? null : dto(totals.gap),
        ready: certainMatches(bank, book).length,
        bank: {
          total: bank.length,
          sum: dto(sum(bank)),
          lines: shown.map((b) => ({
            id: b.id,
            opening: b.opening,
            date: b.date,
            description: b.description,
            amount: dto(b.amount),
            candidates: (candidates.get(b.id) ?? []).map((c) => ({ id: c.id, entryNumber: c.number, date: c.date, description: c.description })),
            openPayment: payments.get((-b.amount).toString()) ?? null,
          })),
        },
        ledger: {
          total: book.length,
          sum: dto(sum(book)),
          overdue: overdue.size,
          lines: [...book]
            .sort((a, b) => Number(overdue.has(b.id)) - Number(overdue.has(a.id)))
            .slice(0, SHOWN)
            .map((b) => ({ id: b.id, entryNumber: b.number, date: b.date, description: b.description, amount: dto(b.amount), overdue: overdue.has(b.id) })),
        },
        matches: await recentMatches(tx, orgId, id, dto),
        imports: imports.map((i, at) => ({
          id: i.id,
          fileName: i.file_name,
          format: i.format,
          from: i.starts_on,
          to: i.ends_on,
          closing: i.closing === null ? null : dto(i.closing),
          checked: i.checked,
          added: i.added,
          importedBy: i.imported_by,
          importedAt: i.imported_at.toISOString(),
          canRemove: at === 0,
        })),
      };
    });
  }

  /** Read a file and say what importing it would do, without keeping anything. */
  async preview(session: Session, orgId: string, id: string, file: StatementFile) {
    return inOrganisation(this.#deps, session, orgId, 'ledger:post', async (tx) => {
      const account = await this.#account(tx, orgId, id, true);
      const reading = this.#read(account, file);
      const { format, csv } = reading;
      const table = csv && {
        columns: [...csv.columns],
        sample: csv.sample.map((r) => [...r]),
        layout: { ...csv.layout, description: [...csv.layout.description] },
        problem: csv.problem,
      };
      if (!reading.statement) return { format, csv: table, statement: null };
      const plan = await this.#plan(tx, orgId, account, reading.statement);
      const { statement, comparison } = plan;
      const dto = (n: bigint) => toDTO(money(n, account.currency));
      const part = (lines: readonly { amount: bigint }[]) => ({ count: lines.length, total: dto(sum(lines)) });
      return {
        format,
        csv: table,
        statement: {
          bankAccount: statement.account ? hint(statement.account) : null,
          from: plan.from,
          to: plan.to,
          opening: statement.opening === undefined ? null : dto(statement.opening),
          closing: statement.closing ? dto(statement.closing.amount) : null,
          checked: statement.checked,
          notes: [...statement.notes],
          moneyIn: part(statement.lines.filter((l) => l.amount > 0n)),
          moneyOut: part(statement.lines.filter((l) => l.amount < 0n)),
          fresh: comparison.fresh.length,
          known: comparison.known,
          suspectedTotal: comparison.suspected.length,
          suspected: comparison.suspected
            .slice(0, 50)
            .map(({ line, like }) => ({ date: line.date, description: line.description, amount: dto(line.amount), likeDate: like.date, likeDescription: like.description })),
          gapAfter: plan.gapAfter === null ? null : dto(plan.gapAfter),
          lines: statement.lines.slice(0, 8).map((l) => ({ date: l.date, description: l.description, amount: dto(l.amount) })),
        },
      };
    });
  }

  /** `suspected`: what to do with lines that look like earlier ones in other words. */
  async import(session: Session, orgId: string, id: string, file: StatementFile & { suspected?: 'leave_out' | 'add' | undefined }, meta: RequestMeta) {
    return inOrganisation(this.#deps, session, orgId, 'ledger:post', async (tx) => {
      const account = await this.#account(tx, orgId, id, true);
      const reading = this.#read(account, file);
      if (!reading.statement) throw unreadable(reading.csv?.problem ?? 'This file cannot be read.');
      const plan = await this.#plan(tx, orgId, account, reading.statement);
      if (plan.comparison.suspected.length && !file.suspected)
        throw new AppError(409, 'SUSPECTED_DUPLICATES', 'Some lines look like ones you already have, described differently. Say whether to leave them out or add them.');
      const { closing } = plan.statement;
      const laterBalance = closing && (!account.history || closing.on > account.history.to);
      if (!linesToKeep(plan, file.suspected).length && !laterBalance) throw new AppError(409, 'NOTHING_NEW', 'Everything in this file was imported before.');
      const source = {
        name: shownName(file.name, plan.statement.account),
        hash: createHash('sha256').update(Buffer.from(file.content, 'base64')).digest('hex'),
      };
      const kept = await this.#keep(tx, orgId, account, plan, file.suspected, source, session.userId, meta);
      await this.#remember(tx, orgId, account, reading, plan.statement);
      return kept;
    });
  }

  /**
   * Keep what a connected bank sent, through the same checks as an imported file. The caller has
   * checked who asks; `userId` is null when SOLVEN read it by itself.
   */
  async addFromBank(orgId: string, id: string, statement: Statement, options: { name: string; userId: string | null }, meta: RequestMeta): Promise<BankOutcome> {
    return this.#deps.db.transaction({ orgId, ...(options.userId ? { userId: options.userId } : {}) }, async (tx) => {
      const account = await this.#account(tx, orgId, id, true);
      if (statement.currency !== account.currency) throw new AppError(422, 'CURRENCY_MISMATCH', 'The bank keeps this account in another currency.');
      const missing = await changedHistory(tx, orgId, id, statement);
      if (missing) return { outcome: 'history_changed', missing };
      if (!statement.lines.length && !statement.closing) return { outcome: 'nothing_new' };
      const plan = await this.#plan(tx, orgId, account, statement);
      const { fresh, suspected } = plan.comparison;
      if (suspected.length) return { outcome: 'history_changed', missing: suspected.length };
      // Once a day is enough to note that nothing happened.
      if (!fresh.length && !(statement.closing && plan.to > (account.history?.to ?? ''))) return { outcome: 'nothing_new' };
      const hash = createHash('sha256')
        .update(JSON.stringify([statement.from, statement.to, statement.lines.map((l) => [l.date, l.amount.toString(), l.description, l.bankId])]))
        .digest('hex');
      const kept = await this.#keep(tx, orgId, account, plan, undefined, { name: options.name, hash }, options.userId, meta);
      await this.#remember(tx, orgId, account, null, statement);
      return { outcome: 'kept', ...kept };
    });
  }

  /** The first day to ask a connected bank for, so that what it sends overlaps with what is here. */
  async readFrom(tx: Tx, orgId: string, id: string, startsOn: string): Promise<string> {
    const { history } = await this.#account(tx, orgId, id);
    if (!history) return startsOn;
    const { rows } = await tx.query<{ last: string | null }>(
      `select max(happened_on)::text as last from statement_lines where org_id = $1 and ledger_account_id = $2 and kind = 'line'`,
      [orgId, id],
    );
    const overlap = [addDays(history.to, -OVERLAP_DAYS), rows[0]?.last ?? history.to].sort()[0] as string;
    return [overlap, history.from].sort()[1] as string;
  }

  /** Store a statement's new lines and match what leaves no doubt. */
  async #keep(
    tx: Tx,
    orgId: string,
    account: Account,
    plan: Plan,
    suspected: 'leave_out' | 'add' | undefined,
    source: { name: string; hash: string },
    userId: string | null,
    meta: RequestMeta,
  ): Promise<Kept> {
    const { statement, comparison, from, to } = plan;
    const lines = linesToKeep(plan, suspected);
    const statementId = randomUUID();
    await tx.query(
      `insert into statements (id, org_id, ledger_account_id, format, file_name, file_hash, starts_on, ends_on, opening, closing, closing_on, checked, added, imported_by)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
      [
        statementId,
        orgId,
        account.id,
        statement.format,
        source.name,
        source.hash,
        from,
        to,
        statement.opening?.toString() ?? null,
        statement.closing?.amount.toString() ?? null,
        statement.closing?.on ?? null,
        statement.checked,
        lines.length,
        userId,
      ],
    );
    // What was there before the first statement is part of the balance, and needs explaining like any other line.
    if (!account.history && statement.opening)
      await tx.query(
        `insert into statement_lines (org_id, ledger_account_id, statement_id, kind, happened_on, amount, description, fingerprint, occurrence)
         values ($1, $2, $3, 'opening', $4, $5, 'Balance before the first statement', 'opening', 1)`,
        [orgId, account.id, statementId, from, statement.opening.toString()],
      );
    await tx.query(
      `insert into statement_lines (org_id, ledger_account_id, statement_id, happened_on, amount, description, fingerprint, occurrence)
       select $1, $2, $3, * from unnest($4::date[], $5::numeric[], $6::text[], $7::text[], $8::int[])`,
      [
        orgId,
        account.id,
        statementId,
        lines.map((l) => l.date),
        lines.map((l) => l.amount.toString()),
        lines.map((l) => l.description),
        lines.map((l) => l.fingerprint),
        lines.map((l) => l.occurrence),
      ],
    );
    const matched = await this.#matchCertain(tx, orgId, account.id, userId);
    await audit(tx, meta, {
      orgId,
      userId: userId ?? undefined,
      action: 'statement.imported',
      targetType: 'ledger_account',
      targetId: account.id,
      // Not the file's name: banks put account numbers in it, and the audit trail is for ever.
      detail: { statementId, format: statement.format, fileHash: source.hash, from, to, added: lines.length, known: comparison.known, matched },
    });
    return { id: statementId, added: lines.length, known: comparison.known, leftOut: suspected === 'add' ? 0 : comparison.suspected.length, matched };
  }

  /** Make every match that leaves no doubt, as after an import. */
  async matchReady(session: Session, orgId: string, id: string, meta: RequestMeta): Promise<{ matched: number }> {
    return inOrganisation(this.#deps, session, orgId, 'ledger:post', async (tx) => {
      await this.#account(tx, orgId, id, true);
      const matched = await this.#matchCertain(tx, orgId, id, session.userId);
      if (matched)
        await audit(tx, meta, { orgId, userId: session.userId, action: 'statement.matched', targetType: 'ledger_account', targetId: id, detail: { how: 'automatic', matched } });
      return { matched };
    });
  }

  /** Match lines that a person says belong together. Both sides must be equal. */
  async match(session: Session, orgId: string, id: string, input: { bankLineIds: string[]; ledgerLineIds: string[] }, meta: RequestMeta): Promise<{ id: string }> {
    return inOrganisation(this.#deps, session, orgId, 'ledger:post', async (tx) => {
      const account = await this.#account(tx, orgId, id, true);
      const [wantedBank, wantedBook] = [[...new Set(input.bankLineIds)], [...new Set(input.ledgerLineIds)]];
      const bank = await openBankLines(tx, orgId, id, wantedBank);
      const book = await openBookLines(tx, orgId, id, wantedBook);
      if (bank.length !== wantedBank.length || book.length !== wantedBook.length) throw noLongerOpen();
      if (bank.length + book.length < 2) throw new AppError(422, 'NOTHING_TO_MATCH', 'Choose at least two lines that belong together.');
      const [left, right] = [sum(bank), sum(book)];
      if (left !== right) {
        const text = (n: bigint) => toDTO(money(n, account.currency)).amount;
        throw new AppError(422, 'UNEQUAL_MATCH', `These are not the same amount: ${text(left)} on the statement, ${text(right)} in the ledger.`);
      }
      const [matchId] = await saveMatches(tx, orgId, id, session.userId, 'manual', [{ bank: wantedBank, book: wantedBook }]);
      await audit(tx, meta, {
        orgId,
        userId: session.userId,
        action: 'statement.matched',
        targetType: 'ledger_account',
        targetId: id,
        detail: { how: 'manual', matchId, bankLines: bank.length, ledgerLines: book.length },
      });
      return { id: matchId as string };
    });
  }

  async undo(session: Session, orgId: string, id: string, matchId: string, meta: RequestMeta): Promise<void> {
    await inOrganisation(this.#deps, session, orgId, 'ledger:post', async (tx) => {
      await this.#account(tx, orgId, id, true);
      const { rowCount } = await tx.query('select 1 from statement_matches where org_id = $1 and ledger_account_id = $2 and id = $3 and undone_at is null', [orgId, id, matchId]);
      if (!rowCount) throw notFound('Match');
      await undoMatches(tx, orgId, [matchId], session.userId);
      await audit(tx, meta, { orgId, userId: session.userId, action: 'statement.match_undone', targetType: 'ledger_account', targetId: id, detail: { matchId } });
    });
  }

  /**
   * Post ledger entries for bank lines that the ledger does not know, such as bank
   * charges or money received. Each line gets its own entry, dated as the bank dated it.
   */
  async record(
    session: Session,
    orgId: string,
    id: string,
    input: { bankLineIds: string[]; otherAccountId: string; description?: string | undefined; notAnOpenPayment?: boolean | undefined },
    meta: RequestMeta,
  ): Promise<{ entries: number }> {
    return inOrganisation(this.#deps, session, orgId, 'ledger:post', async (tx) => {
      if (input.otherAccountId === id) throw new AppError(422, 'SAME_ACCOUNT', 'Choose the other account: where the money came from, or what it was for.');
      const other = (await lockAccounts(tx, orgId, [id, input.otherAccountId])).get(input.otherAccountId);
      const account = await this.#account(tx, orgId, id, true);
      if (!other) throw notFound('Account');
      const { currency } = account;
      if (other.currency !== currency) throw new AppError(422, 'CURRENCY_MISMATCH', 'Both accounts must be in the same currency.');
      const wanted = [...new Set(input.bankLineIds)];
      const lines = await openBankLines(tx, orgId, id, wanted);
      if (lines.length !== wanted.length) throw noLongerOpen();

      // Recording it here and again when the payment finishes would count it twice.
      if (!input.notAnOpenPayment) {
        const payments = await openPayments(tx, orgId, id);
        const found = lines.map((l) => payments.get((-l.amount).toString())).find(Boolean);
        if (found)
          throw new AppError(
            409,
            'OPEN_PAYMENT',
            `This may be the payment "${found.reference}", which is not finished yet. SOLVEN records that payment by itself once it is confirmed, so recording it here too would count it twice.`,
          );
      }
      const made: Match[] = [];
      for (const l of lines) {
        const [amount, incoming] = [l.amount < 0n ? -l.amount : l.amount, l.amount > 0n];
        const entryId = await insertEntry(tx, {
          orgId,
          kind: 'manual',
          description: (input.description?.trim() || l.description).slice(0, 200),
          postedBy: session.userId,
          happenedOn: l.date,
          lines: [
            { accountId: id, direction: incoming ? 'DEBIT' : 'CREDIT', amount, currency },
            { accountId: other.id, direction: incoming ? 'CREDIT' : 'DEBIT', amount, currency },
          ],
        });
        const { rows } = await tx.query<{ id: string }>('select id::text from journal_lines where entry_id = $1 and account_id = $2', [entryId, id]);
        made.push({ bank: [l.id], book: rows.map((r) => r.id) });
      }
      await keepHeldMoney(tx, [id, other.id]);
      await saveMatches(tx, orgId, id, session.userId, 'recorded', made);
      await audit(tx, meta, {
        orgId,
        userId: session.userId,
        action: 'statement.recorded',
        targetType: 'ledger_account',
        targetId: id,
        detail: { entries: made.length, otherAccountId: other.id, ...(input.notAnOpenPayment ? { notAnOpenPayment: true } : {}) },
      });
      return { entries: made.length };
    }).catch(ledgerRefusal);
  }

  /** Take back the newest import. Ledger entries stay, because nothing there is ever removed. */
  async remove(session: Session, orgId: string, id: string, statementId: string, meta: RequestMeta): Promise<void> {
    await inOrganisation(this.#deps, session, orgId, 'ledger:post', async (tx) => {
      await this.#account(tx, orgId, id, true);
      const { rows } = await tx.query<{ match_id: string }>(
        'select distinct match_id from statement_lines where org_id = $1 and ledger_account_id = $2 and statement_id = $3 and match_id is not null',
        [orgId, id, statementId],
      );
      await undoMatches(
        tx,
        orgId,
        rows.map((r) => r.match_id),
        session.userId,
      );
      const { rowCount } = await tx.query('delete from statements where org_id = $1 and ledger_account_id = $2 and id = $3', [orgId, id, statementId]);
      if (!rowCount) throw notFound('Import');
      await tx.query('delete from statement_accounts a where a.ledger_account_id = $1 and not exists (select 1 from statements s where s.ledger_account_id = $1)', [id]);
      await audit(tx, meta, {
        orgId,
        userId: session.userId,
        action: 'statement.removed',
        targetType: 'ledger_account',
        targetId: id,
        detail: { statementId, matchesUndone: rows.length },
      });
    }).catch((err: unknown) => {
      if (violatedConstraint(err) === 'statement_newest_first')
        throw new AppError(409, 'NOT_THE_NEWEST', 'Only the newest import can be removed, because later ones were compared with it. Start with the newest.');
      throw err;
    });
  }

  /** Take back every import of an account, newest first. */
  async removeAll(session: Session, orgId: string, id: string, meta: RequestMeta): Promise<{ removed: number }> {
    return inOrganisation(this.#deps, session, orgId, 'ledger:post', async (tx) => {
      await this.#account(tx, orgId, id, true);
      const matches = await tx.query<{ id: string }>('select id from statement_matches where org_id = $1 and ledger_account_id = $2 and undone_at is null', [orgId, id]);
      await undoMatches(
        tx,
        orgId,
        matches.rows.map((m) => m.id),
        session.userId,
      );
      const { rows } = await tx.query<{ id: string }>('select id from statements where org_id = $1 and ledger_account_id = $2 order by imported_at desc', [orgId, id]);
      for (const s of rows) await tx.query('delete from statements where org_id = $1 and id = $2', [orgId, s.id]);
      await tx.query('delete from statement_accounts where org_id = $1 and ledger_account_id = $2', [orgId, id]);
      if (rows.length)
        await audit(tx, meta, {
          orgId,
          userId: session.userId,
          action: 'statement.all_removed',
          targetType: 'ledger_account',
          targetId: id,
          detail: { removed: rows.length, matchesUndone: matches.rows.length },
        });
      return { removed: rows.length };
    });
  }

  /** `change`: hold the account, so that two people cannot work on it at the same moment. */
  async #account(tx: Tx, orgId: string, id: string, change = false): Promise<Account> {
    if (change) await lockAccounts(tx, orgId, [id]);
    const { rows } = await tx.query<{
      name: string;
      type: AccountType;
      currency: string;
      status: string;
      account_envelope: string | null;
      csv_layout: Account['remembered'];
      has_opening: boolean | null;
      fed: boolean;
      starts_on: string | null;
      ends_on: string | null;
    }>(
      `select a.name, a.type, a.currency, a.status, sa.account_envelope, sa.csv_layout, s.starts_on::text, s.ends_on::text,
              (select f.opening is not null from statements f where f.ledger_account_id = a.id order by f.imported_at limit 1) as has_opening,
              exists (select 1 from bank_feeds b where b.ledger_account_id = a.id and b.status = 'active') as fed
       from ledger_accounts a left join statement_accounts sa on sa.ledger_account_id = a.id
       cross join lateral (select min(x.starts_on) as starts_on, max(x.ends_on) as ends_on from statements x where x.ledger_account_id = a.id) s
       where a.org_id = $1 and a.id = $2`,
      [orgId, id],
    );
    const a = rows[0];
    if (!a) throw notFound('Account');
    if ((a.type !== 'ASSET' && a.type !== 'LIABILITY') || !CURRENCIES.includes(a.currency))
      throw new AppError(422, 'NOT_A_BANK_ACCOUNT', 'Statements belong to a bank account or credit card: an asset or liability account in an ordinary currency.');
    if (change && a.status !== 'active') throw new AppError(409, 'ACCOUNT_CLOSED', 'This account is closed.');
    return {
      id,
      name: a.name,
      currency: a.currency,
      bankAccount: a.account_envelope ? open(this.#keyring, a.account_envelope, secretContext.statementAccount(orgId, id)) : undefined,
      remembered: a.csv_layout,
      fed: a.fed,
      history: a.starts_on && a.ends_on ? { hasOpening: a.has_opening ?? false, from: a.starts_on, to: a.ends_on } : null,
    };
  }

  #read(account: Account, file: StatementFile): Reading {
    if (account.fed) throw new AppError(409, 'READ_FROM_BANK', 'SOLVEN reads this account directly from the bank, so it needs no files.');
    const bytes = Buffer.from(file.content, 'base64');
    if (bytes.toString('base64') !== file.content) throw unreadable('This file did not arrive whole. Try again.');
    const ctx: ReadContext = {
      currency: account.currency,
      exponent: getCurrency(account.currency).exponent,
      account: account.bankAccount,
      today: new Date().toISOString().slice(0, 10),
    };
    const reading = readStatement(bytes, ctx, file.layout);
    const { remembered } = account;
    if (file.layout || !reading.csv || remembered?.columns.join('\n') !== reading.csv.columns.join('\n')) return reading;
    // The rows above the table can differ from file to file, so its start is looked for each time.
    const skip = reading.csv.guessed.skip + remembered.layout.skip - remembered.skip;
    return skip < 0 ? reading : readStatement(bytes, ctx, { ...remembered.layout, skip });
  }

  async #plan(tx: Tx, orgId: string, account: Account, statement: Statement): Promise<Plan> {
    await this.#checkBankAccount(tx, orgId, account, statement);
    const today = new Date().toISOString().slice(0, 10);
    const [first, last] = [statement.lines[0]?.date, statement.lines.at(-1)?.date];
    const days = [statement.from, statement.to, first, last, statement.closing?.on].filter((d) => d !== undefined).sort();
    const [from, latest] = [days[0], days.at(-1)];
    if (!from || !latest || (!first && !statement.closing)) throw unreadable('There are no transactions in this file.');
    // A bank may name a period that has not ended. Only days that are over, or have lines, are covered.
    const ended = [latest, today].sort()[0] as string;
    const to = [from, last ?? from, ended].sort().at(-1) as string;

    const stored = first && last ? await storedLines(tx, orgId, account.id, statement.format, addDays(first, -3), addDays(last, 3)) : [];
    const comparison = compare(mark(statement.lines), stored, account.history?.to ?? null);
    const oldest = [...comparison.fresh, ...comparison.suspected.map((s) => s.line)].map((l) => l.date).sort()[0];
    if (account.history?.hasOpening && oldest && oldest < account.history.from)
      throw new AppError(
        409,
        'OLDER_THAN_FIRST',
        `This file has lines from ${oldest}, but your first statement began on ${account.history.from} with the balance of that day. To go further back, remove the imports and start again with the oldest file.`,
      );
    return { statement, comparison, from, to, gapAfter: await this.#gapAfter(tx, orgId, account, statement, comparison) };
  }

  /** The wrong bank account's statement would look like dozens of missing and unknown payments. */
  async #checkBankAccount(tx: Tx, orgId: string, account: Account, statement: Statement): Promise<void> {
    const given = statement.account;
    if (!given) return;
    const refuse = (why: string) => new AppError(409, 'OTHER_BANK_ACCOUNT', `This is a statement of the bank account ending in ${hint(given)}, but ${why}`);
    if (account.bankAccount) {
      if (sameBankAccount(account.bankAccount, given)) return;
      throw refuse(`"${account.name}" is the one ending in ${hint(account.bankAccount)}.`);
    }
    const { rows } = await tx.query<{ id: string; name: string; account_envelope: string }>(
      'select a.id, a.name, s.account_envelope from statement_accounts s join ledger_accounts a on a.id = s.ledger_account_id where s.org_id = $1 and s.account_envelope is not null',
      [orgId],
    );
    const other = rows.find((r) => sameBankAccount(open(this.#keyring, r.account_envelope, secretContext.statementAccount(orgId, r.id)), given));
    if (other) throw refuse(`its statements already belong to "${other.name}".`);
  }

  async #gapAfter(tx: Tx, orgId: string, account: Account, statement: Statement, comparison: Comparison): Promise<bigint | null> {
    if (!account.history) return statement.opening !== undefined && statement.closing ? 0n : null;
    if (!account.history.hasOpening) return null;
    const before = await newestBalance(tx, orgId, account.id);
    const newest = statement.closing && (!before || statement.closing.on >= before.on) ? statement.closing : before;
    if (!newest) return null;
    const { rows } = await tx.query<{ total: string }>(
      'select coalesce(sum(amount), 0)::text as total from statement_lines where org_id = $1 and ledger_account_id = $2 and happened_on <= $3',
      [orgId, account.id, newest.on],
    );
    return newest.amount - BigInt(rows[0]?.total ?? '0') - sum(comparison.fresh.filter((l) => l.date <= newest.on));
  }

  async #remember(tx: Tx, orgId: string, account: Account, reading: Reading | null, statement: Statement): Promise<void> {
    const envelope = !account.bankAccount && statement.account ? seal(this.#keyring, statement.account, secretContext.statementAccount(orgId, account.id)) : null;
    const layout = reading?.csv && { columns: reading.csv.columns, skip: reading.csv.guessed.skip, layout: reading.csv.layout };
    await tx.query(
      `insert into statement_accounts (ledger_account_id, org_id, account_envelope, key_id, account_hint, csv_layout) values ($1, $2, $3, $4, $5, $6)
       on conflict (ledger_account_id) do update set
         account_envelope = coalesce(statement_accounts.account_envelope, excluded.account_envelope),
         key_id = coalesce(statement_accounts.key_id, excluded.key_id),
         account_hint = coalesce(statement_accounts.account_hint, excluded.account_hint),
         csv_layout = coalesce(excluded.csv_layout, statement_accounts.csv_layout)`,
      [account.id, orgId, envelope, envelope && envelopeKeyId(envelope), envelope && hint(statement.account as string), layout ? JSON.stringify(layout) : null],
    );
  }

  async #matchCertain(tx: Tx, orgId: string, id: string, userId: string | null): Promise<number> {
    const matches = certainMatches(await openBankLines(tx, orgId, id), await openBookLines(tx, orgId, id));
    await saveMatches(tx, orgId, id, userId, 'automatic', matches);
    return matches.length;
  }
}

const linesToKeep = ({ comparison }: Plan, suspected: 'leave_out' | 'add' | undefined) =>
  suspected === 'add' ? [...comparison.fresh, ...comparison.suspected.map((s) => s.line)] : comparison.fresh;

/** How many lines that this bank sent before, for the same days, it does not send any more. Booked lines never vanish. */
async function changedHistory(tx: Tx, orgId: string, id: string, statement: Statement): Promise<number> {
  if (!statement.from) return 0;
  const sent = new Set(mark(statement.lines).map((l) => `${l.fingerprint}:${l.occurrence}`));
  const before = (await storedLines(tx, orgId, id, 'bank', statement.from, statement.to ?? statement.from)).filter((l) => !l.otherFormat);
  return before.filter((l) => !sent.has(`${l.fingerprint}:${l.occurrence}`)).length;
}

/** Banks like to put the account number in the name of the file. Its last characters are enough. */
function shownName(name: string, account: string | undefined): string {
  let shown = clean(name);
  if (account && account.length > 4) shown = shown.replaceAll(account, `...${hint(account)}`);
  const isDay = (digits: string) => /^(?:19|20)\d{2}(?:0[1-9]|1[0-2])[0-3]\d$/.test(digits);
  return shown.replace(/\d{8,}/g, (digits) => (isDay(digits) ? digits : `...${digits.slice(-4)}`)).slice(0, 200) || 'Statement';
}

const noLongerOpen = () => new AppError(409, 'NO_LONGER_OPEN', 'One of these lines has been matched already. Load the page again.');
