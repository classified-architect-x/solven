import { randomUUID } from 'node:crypto';
import { testCurrencyFor } from '@solven/core';
import { audit, type RequestMeta } from '../audit.js';
import type { Session } from '../auth/service.js';
import { type Tx, violatedConstraint } from '../db.js';
import { AppError, notFound } from '../errors.js';
import { type AccessDeps, inOrganisation } from '../organisations/access.js';
import { envelopeKeyId, type Keyring, open, seal, secretContext } from '../security/envelope.js';
import { addDays } from '../statements/numbers.js';
import type { BankOutcome, StatementService } from '../statements/service.js';
import { type Bank, type BankAccount, BankProblem, type BankReader } from './bank.js';

export type Keys = Readonly<Record<string, string>>;
export type ReadResult = (BankOutcome & { readonly notes?: readonly string[] }) | { readonly outcome: 'failed'; readonly message: string };

interface Feed {
  readonly id: string;
  readonly connectionId: string;
  readonly ledgerAccountId: string;
  readonly bankAccountId: string;
  readonly since: string;
}

const EVERY_HOURS = 4;
const RETRY_MINUTES = 30;
const FURTHEST_BACK_DAYS = 365;

/**
 * Connects an organisation to its bank, for reading only. Questions to the bank are
 * asked between database transactions, never inside one, and what comes back goes
 * through the same checks as an imported statement file.
 */
export class BankService {
  readonly #deps: AccessDeps;
  readonly #keyring: Keyring;
  readonly #statements: StatementService;
  readonly #banks: ReadonlyMap<string, Bank>;
  /** Signed-in readers, so that not every question needs a new sign-in. Forgotten when the keys change. */
  readonly #readers = new Map<string, { envelope: string; reader: BankReader }>();

  constructor(deps: AccessDeps, keyring: Keyring, statements: StatementService, banks: readonly Bank[]) {
    this.#deps = deps;
    this.#keyring = keyring;
    this.#statements = statements;
    this.#banks = new Map(banks.map((b) => [b.id, b]));
  }

  get banks() {
    return [...this.#banks.values()].map(({ id, name, mode, help, keys }) => ({ id, name, mode, help, keys: keys.map((k) => ({ ...k })) }));
  }

  async list(session: Session, orgId: string) {
    return inOrganisation(this.#deps, session, orgId, 'ledger:read', async (tx) => {
      const connections = await tx.query<{ id: string; bank: string; mode: 'sandbox'; name: string; can_pay: boolean; created_at: Date; created_by: string; revoked: boolean }>(
        `select c.id, c.bank, c.mode, c.name, c.can_pay, c.created_at, u.display_name as created_by, k.revoked_at is not null as revoked
         from bank_connections c join users u on u.id = c.created_by join encrypted_credentials k on k.id = c.credential_id
         where c.org_id = $1 and c.status = 'active' order by c.name limit 100`,
        [orgId],
      );
      const feeds = await tx.query<{
        id: string;
        connection_id: string;
        ledger_account_id: string;
        ledger_account: string;
        bank_account_name: string;
        starts_on: string;
        last_read_at: Date | null;
        failing_since: Date | null;
        stopped_at: Date | null;
        note: string | null;
      }>(
        `select f.id, f.connection_id, f.ledger_account_id, a.name as ledger_account, f.bank_account_name, f.starts_on::text, f.last_read_at, f.failing_since, f.stopped_at, f.note
         from bank_feeds f join ledger_accounts a on a.id = f.ledger_account_id where f.org_id = $1 and f.status = 'active' order by a.name limit 1000`,
        [orgId],
      );
      return connections.rows.map((c) => ({
        id: c.id,
        bank: c.bank,
        bankName: this.#banks.get(c.bank)?.name ?? c.bank,
        mode: c.mode,
        name: c.name,
        canPay: c.can_pay,
        keysErased: c.revoked,
        createdAt: c.created_at.toISOString(),
        createdBy: c.created_by,
        feeds: feeds.rows
          .filter((f) => f.connection_id === c.id)
          .map((f) => ({
            id: f.id,
            ledgerAccountId: f.ledger_account_id,
            ledgerAccount: f.ledger_account,
            bankAccount: f.bank_account_name,
            startsOn: f.starts_on,
            lastReadAt: f.last_read_at?.toISOString() ?? null,
            failingSince: f.failing_since?.toISOString() ?? null,
            stoppedAt: f.stopped_at?.toISOString() ?? null,
            note: f.note,
          })),
      }));
    });
  }

  /** Try the keys first, so that only keys that work are kept. */
  async connect(session: Session, orgId: string, input: { bank: string; name: string; keys: Keys }, meta: RequestMeta): Promise<{ id: string; canPay: boolean }> {
    await this.#mayManage(session, orgId);
    const bank = this.#banks.get(input.bank);
    if (!bank) throw notFound('Bank');
    const secret = this.#sealable(bank, input.keys);
    const { canPay } = await bank.open(input.keys).signIn().catch(asRefusal);
    const [id, credentialId] = [randomUUID(), randomUUID()];
    const envelope = seal(this.#keyring, secret, secretContext.credential(orgId, credentialId));
    const name = input.name.trim();
    try {
      await inOrganisation(this.#deps, session, orgId, 'credentials:manage', async (tx) => {
        await tx.query(
          `insert into encrypted_credentials (id, org_id, kind, provider, label, envelope, key_id, hint, created_by) values ($1, $2, 'financial_provider', $3, $4, $5, $6, '…', $7)`,
          [credentialId, orgId, `bank-${bank.id}`, `${name.slice(0, 60)} ${id.slice(0, 8)}`, envelope, envelopeKeyId(envelope), session.userId],
        );
        await tx.query('insert into bank_connections (id, org_id, bank, name, credential_id, can_pay, created_by) values ($1, $2, $3, $4, $5, $6, $7)', [
          id,
          orgId,
          bank.id,
          name,
          credentialId,
          canPay,
          session.userId,
        ]);
        await audit(tx, meta, {
          orgId,
          userId: session.userId,
          action: 'bank.connected',
          targetType: 'bank_connection',
          targetId: id,
          detail: { bank: bank.id, mode: bank.mode, name, canPay },
        });
      });
    } catch (err) {
      if (violatedConstraint(err) === 'bank_connections_one_name') throw new AppError(409, 'NAME_IN_USE', 'Another connection already has this name.');
      throw err;
    }
    return { id, canPay };
  }

  /** Put new keys in place of old ones, for example after they ran out. */
  async replaceKeys(session: Session, orgId: string, id: string, keys: Keys, meta: RequestMeta): Promise<{ canPay: boolean }> {
    const bank = await inOrganisation(this.#deps, session, orgId, 'credentials:manage', (tx) => this.#connection(tx, orgId, id));
    const secret = this.#sealable(bank.bank, keys);
    const { canPay } = await bank.bank.open(keys).signIn().catch(asRefusal);
    await inOrganisation(this.#deps, session, orgId, 'credentials:manage', async (tx) => {
      const envelope = seal(this.#keyring, secret, secretContext.credential(orgId, bank.credentialId));
      const { rowCount } = await tx.query('update encrypted_credentials set envelope = $3, key_id = $4, rotated_at = now() where org_id = $1 and id = $2 and revoked_at is null', [
        orgId,
        bank.credentialId,
        envelope,
        envelopeKeyId(envelope),
      ]);
      if (!rowCount) throw new AppError(409, 'KEYS_ERASED', 'The keys of this connection were erased. Disconnect it and connect again.');
      await tx.query('update bank_connections set can_pay = $3 where org_id = $1 and id = $2', [orgId, id, canPay]);
      await tx.query(
        `update bank_feeds set stopped_at = null, failing_since = null, note = null, next_read_at = now() where org_id = $1 and connection_id = $2 and status = 'active'`,
        [orgId, id],
      );
      await audit(tx, meta, { orgId, userId: session.userId, action: 'bank.keys_replaced', targetType: 'bank_connection', targetId: id, detail: { canPay } });
    });
    this.#readers.delete(id);
    return { canPay };
  }

  /** Erase the keys and stop reading. What was read stays, as any imported statement does. */
  async disconnect(session: Session, orgId: string, id: string, meta: RequestMeta): Promise<void> {
    await inOrganisation(this.#deps, session, orgId, 'credentials:manage', async (tx) => {
      const { credentialId } = await this.#connection(tx, orgId, id);
      await tx.query('update encrypted_credentials set envelope = null, key_id = null, revoked_at = now() where org_id = $1 and id = $2 and revoked_at is null', [
        orgId,
        credentialId,
      ]);
      await tx.query(`update bank_feeds set status = 'ended' where org_id = $1 and connection_id = $2 and status = 'active'`, [orgId, id]);
      await tx.query(`update bank_connections set status = 'ended', ended_at = now() where org_id = $1 and id = $2`, [orgId, id]);
      await audit(tx, meta, { orgId, userId: session.userId, action: 'bank.disconnected', targetType: 'bank_connection', targetId: id });
    });
    this.#readers.delete(id);
  }

  /** The accounts at the bank, and which of them are already read. Asked live; numbers are not kept. */
  async accounts(session: Session, orgId: string, id: string) {
    await this.#mayManage(session, orgId);
    const found = await (await this.#reader(orgId, id)).accounts().catch(asRefusal);
    return inOrganisation(this.#deps, session, orgId, 'credentials:manage', async (tx) => {
      const { rows } = await tx.query<{ bank_account_id: string; name: string }>(
        `select f.bank_account_id, a.name from bank_feeds f join ledger_accounts a on a.id = f.ledger_account_id where f.org_id = $1 and f.connection_id = $2 and f.status = 'active'`,
        [orgId, id],
      );
      const linked = new Map(rows.map((r) => [r.bank_account_id, r.name]));
      return found.map((a) => ({ id: a.id, name: a.name, ending: ending(a), readInto: linked.get(a.id) ?? null }));
    });
  }

  /** Read one bank account into one ledger account from now on. */
  async link(session: Session, orgId: string, id: string, input: { bankAccountId: string; ledgerAccountId: string; startsOn: string }, meta: RequestMeta): Promise<{ id: string }> {
    await this.#mayManage(session, orgId);
    const today = new Date().toISOString().slice(0, 10);
    if (input.startsOn > today || input.startsOn < addDays(today, -FURTHEST_BACK_DAYS)) throw new AppError(422, 'BAD_START', 'Choose a first day within the last year.');
    const reader = await this.#reader(orgId, id);
    const account = (await reader.accounts().catch(asRefusal)).find((a) => a.id === input.bankAccountId);
    if (!account) throw notFound('Bank account');
    const currency = testCurrencyFor(await reader.currency(account.id).catch(asRefusal))?.code;
    if (!currency) throw new AppError(422, 'CURRENCY_NOT_SUPPORTED', 'SOLVEN has no test money for the currency of this bank account yet.');
    const feedId = randomUUID();
    try {
      await inOrganisation(this.#deps, session, orgId, 'credentials:manage', async (tx) => {
        await this.#connection(tx, orgId, id);
        const { rows } = await tx.query<{ type: string; currency: string; status: string; files: boolean }>(
          `select a.type, a.currency, a.status, exists (select 1 from statements s where s.ledger_account_id = a.id and s.format <> 'bank') as files
           from ledger_accounts a where a.org_id = $1 and a.id = $2 for no key update`,
          [orgId, input.ledgerAccountId],
        );
        const ledger = rows[0];
        if (!ledger) throw notFound('Account');
        if ((ledger.type !== 'ASSET' && ledger.type !== 'LIABILITY') || ledger.status !== 'active' || ledger.currency !== currency)
          throw new AppError(422, 'ACCOUNT_DOES_NOT_FIT', `Choose an open asset or liability account in ${currency}. A test bank's made-up money is kept apart from real money.`);
        if (ledger.files) throw new AppError(409, 'HAS_IMPORTED_FILES', 'Statement files were imported into this account. Choose another one, or remove those imports first.');
        await tx.query(
          `insert into bank_feeds (id, org_id, connection_id, ledger_account_id, currency, bank_account_id, bank_account_name, starts_on, created_by) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [feedId, orgId, id, input.ledgerAccountId, currency, account.id, `${account.name} (${ending(account)})`.slice(0, 200), input.startsOn, session.userId],
        );
        await audit(tx, meta, {
          orgId,
          userId: session.userId,
          action: 'bank.account_linked',
          targetType: 'ledger_account',
          targetId: input.ledgerAccountId,
          detail: { connectionId: id, feedId, startsOn: input.startsOn },
        });
      });
    } catch (err) {
      if (violatedConstraint(err) === 'bank_feeds_one_per_ledger_account')
        throw new AppError(409, 'ACCOUNT_IN_USE', 'Another bank account is already read into this ledger account.');
      if (violatedConstraint(err) === 'bank_feeds_one_per_bank_account')
        throw new AppError(409, 'ACCOUNT_IN_USE', 'This bank account is already read into another ledger account.');
      throw err;
    }
    return { id: feedId };
  }

  async unlink(session: Session, orgId: string, id: string, feedId: string, meta: RequestMeta): Promise<void> {
    await inOrganisation(this.#deps, session, orgId, 'credentials:manage', async (tx) => {
      const { rows } = await tx.query<{ ledger_account_id: string }>(
        `update bank_feeds set status = 'ended' where org_id = $1 and id = $2 and connection_id = $3 and status = 'active' returning ledger_account_id`,
        [orgId, feedId, id],
      );
      if (!rows[0]) throw notFound('Linked account');
      await audit(tx, meta, {
        orgId,
        userId: session.userId,
        action: 'bank.account_unlinked',
        targetType: 'ledger_account',
        targetId: rows[0].ledger_account_id,
        detail: { feedId },
      });
    });
  }

  /** Read now, because a person asks. Also starts again what had stopped. */
  async readNow(session: Session, orgId: string, id: string, feedId: string, meta: RequestMeta): Promise<ReadResult> {
    await inOrganisation(this.#deps, session, orgId, 'ledger:post', async (tx) => {
      const { rowCount } = await tx.query(`select 1 from bank_feeds where org_id = $1 and id = $2 and connection_id = $3 and status = 'active'`, [orgId, feedId, id]);
      if (!rowCount) throw notFound('Linked account');
    });
    return this.#read(orgId, feedId, session.userId, meta);
  }

  /** Read because it is due. Nobody is present, so nothing can be asked. */
  readDue(orgId: string, feedId: string, meta: RequestMeta): Promise<ReadResult> {
    return this.#read(orgId, feedId, null, meta);
  }

  async #read(orgId: string, feedId: string, userId: string | null, meta: RequestMeta): Promise<ReadResult> {
    const feed = await this.#deps.db.transaction({ orgId }, async (tx): Promise<Feed | null> => {
      const { rows } = await tx.query<{ connection_id: string; ledger_account_id: string; bank_account_id: string; starts_on: string }>(
        `select connection_id, ledger_account_id, bank_account_id, starts_on::text from bank_feeds where org_id = $1 and id = $2 and status = 'active'`,
        [orgId, feedId],
      );
      const f = rows[0];
      if (!f) return null;
      const since = await this.#statements.readFrom(tx, orgId, f.ledger_account_id, f.starts_on);
      return { id: feedId, connectionId: f.connection_id, ledgerAccountId: f.ledger_account_id, bankAccountId: f.bank_account_id, since };
    });
    if (!feed) return { outcome: 'nothing_new' };
    let result: ReadResult;
    let stop = false;
    try {
      const statement = await (await this.#reader(orgId, feed.connectionId)).statement(feed.bankAccountId, feed.since);
      const outcome = await this.#statements.addFromBank(orgId, feed.ledgerAccountId, statement, { name: 'Read from the bank', userId }, meta);
      result = { ...outcome, notes: statement.notes };
      stop = outcome.outcome === 'history_changed';
    } catch (err) {
      if (!(err instanceof BankProblem) && !(err instanceof AppError)) throw err;
      result = { outcome: 'failed', message: err.message };
      // Waiting solves a bank that does not answer. It does not solve anything else.
      stop = !(err instanceof BankProblem && err.kind === 'unreachable');
    }
    await this.#note(orgId, feedId, result, stop);
    return result;
  }

  /** Remember how it went, for people and for the next round. */
  async #note(orgId: string, feedId: string, result: ReadResult, stop: boolean): Promise<void> {
    const failed = result.outcome === 'failed';
    const note = failed
      ? result.message
      : result.outcome === 'history_changed'
        ? `The bank no longer sends ${result.missing === 1 ? 'a transaction' : `${result.missing} transactions`} that it sent before, so nothing new was kept. Test banks do this when they make up new data. To go on, remove the imports of this account and read again.`
        : (result.notes?.join(' ') ?? '');
    await this.#deps.db.transaction({ orgId }, (tx) =>
      tx.query(
        `update bank_feeds set note = nullif($3, ''), stopped_at = case when $4 then coalesce(stopped_at, now()) end,
           failing_since = case when $5 then coalesce(failing_since, now()) end, last_read_at = case when $5 or $4 then last_read_at else now() end,
           next_read_at = now() + make_interval(mins => $6)
         where org_id = $1 and id = $2 and status = 'active'`,
        [orgId, feedId, note.slice(0, 500), stop, failed, failed ? RETRY_MINUTES : EVERY_HOURS * 60],
      ),
    );
  }

  /** Refuse before the bank is asked anything on behalf of someone who may not ask. */
  async #mayManage(session: Session, orgId: string): Promise<void> {
    await inOrganisation(this.#deps, session, orgId, 'credentials:manage', async () => undefined);
  }

  async #connection(tx: Tx, orgId: string, id: string): Promise<{ bank: Bank; credentialId: string; envelope: string | null }> {
    const { rows } = await tx.query<{ bank: string; credential_id: string; envelope: string | null }>(
      `select c.bank, c.credential_id, k.envelope from bank_connections c join encrypted_credentials k on k.id = c.credential_id where c.org_id = $1 and c.id = $2 and c.status = 'active'`,
      [orgId, id],
    );
    const bank = rows[0] && this.#banks.get(rows[0].bank);
    if (!rows[0] || !bank) throw notFound('Bank connection');
    return { bank, credentialId: rows[0].credential_id, envelope: rows[0].envelope };
  }

  async #reader(orgId: string, id: string): Promise<BankReader> {
    const { bank, credentialId, envelope } = await this.#deps.db.transaction({ orgId }, (tx) => this.#connection(tx, orgId, id));
    if (!envelope) throw new AppError(409, 'KEYS_ERASED', 'The keys of this connection were erased. Disconnect it and connect again.');
    const known = this.#readers.get(id);
    if (known?.envelope === envelope) return known.reader;
    const reader = bank.open(this.#keysFrom(bank, open(this.#keyring, envelope, secretContext.credential(orgId, credentialId))));
    this.#readers.set(id, { envelope, reader });
    return reader;
  }

  #sealable(bank: Bank, keys: Keys): string {
    const wanted = bank.keys.map((k) => k.id);
    if (Object.keys(keys).length !== wanted.length || wanted.some((k) => !keys[k])) throw new AppError(422, 'KEYS_INCOMPLETE', `${bank.name} needs ${wanted.length} keys.`);
    return JSON.stringify(Object.fromEntries(wanted.map((k) => [k, keys[k]])));
  }

  /** The general credentials page can replace any secret with any text, so do not assume that these are keys. */
  #keysFrom(bank: Bank, secret: string): Keys {
    try {
      const keys = JSON.parse(secret) as Keys;
      this.#sealable(bank, keys);
      return keys;
    } catch {
      throw new AppError(409, 'KEYS_UNUSABLE', 'The stored keys of this connection cannot be used. Enter them again.');
    }
  }
}

const ending = (a: BankAccount) => `...${a.number.replace(/\W/g, '').slice(-4)}`;

const STATUS = { unreachable: 503, refused: 422, unusable: 503 } as const;
const CODE = { unreachable: 'BANK_UNAVAILABLE', refused: 'BANK_REFUSED', unusable: 'BANK_ANSWER_UNUSABLE' } as const;

function asRefusal(err: unknown): never {
  if (err instanceof BankProblem) throw new AppError(STATUS[err.kind], CODE[err.kind], err.message);
  throw err;
}
