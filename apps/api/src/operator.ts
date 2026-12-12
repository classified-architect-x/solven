import { randomUUID } from 'node:crypto';
import { userInfo } from 'node:os';
import pg from 'pg';
import { envelopeKeyId, type Keyring, rewrap, secretContext } from './security/envelope.js';
import { hashPassword, passwordProblem } from './security/passwords.js';

/**
 * Operator actions. They connect with the owner role, straight to PostgreSQL, so
 * they keep working when the API or any AI provider is down. Every change is
 * written to the platform audit chain in the same transaction.
 */
export interface ControlChange {
  readonly globalFreeze?: boolean;
  readonly readOnly?: boolean;
}

export class Operator {
  readonly #client: pg.Client;
  readonly #name: string;

  private constructor(client: pg.Client, name: string) {
    this.#client = client;
    this.#name = name;
  }

  static async connect(connectionString: string, name = userInfo().username): Promise<Operator> {
    const client = new pg.Client({ connectionString, application_name: 'solven-operator' });
    await client.connect();
    return new Operator(client, `operator:${name}`);
  }

  close(): Promise<void> {
    return this.#client.end();
  }

  async controls(): Promise<{ globalFreeze: boolean; readOnly: boolean; reason: string | null; changedBy: string; changedAt: Date }> {
    const { rows } = await this.#client.query('select global_freeze, read_only, reason, changed_by, changed_at from platform_controls');
    const r = rows[0];
    if (!r) throw new Error('Platform controls are missing from the database.');
    return { globalFreeze: r.global_freeze, readOnly: r.read_only, reason: r.reason, changedBy: r.changed_by, changedAt: r.changed_at };
  }

  async setControls(change: ControlChange, reason: string, action = 'platform.controls_changed'): Promise<void> {
    await this.#transaction(async () => {
      await this.#client.query(
        `update platform_controls set global_freeze = coalesce($1, global_freeze), read_only = coalesce($2, read_only),
           reason = $3, changed_by = $4, changed_at = now()`,
        [change.globalFreeze ?? null, change.readOnly ?? null, reason, this.#name],
      );
      await this.#audit(action, { ...change, reason });
    });
  }

  /** Freeze execution, stop all changes and sign everyone out, as one step. */
  async startIncident(reason: string): Promise<number> {
    return this.#transaction(async () => {
      await this.#client.query('update platform_controls set global_freeze = true, read_only = true, reason = $1, changed_by = $2, changed_at = now()', [reason, this.#name]);
      const { rowCount } = await this.#client.query(`update sessions set revoked_at = now(), revoked_reason = 'security_incident' where revoked_at is null`);
      await this.#audit('platform.incident_started', { reason, sessionsEnded: rowCount ?? 0 });
      return rowCount ?? 0;
    });
  }

  async createUser(email: string, displayName: string, password: string): Promise<string> {
    const clean = email.trim().toLowerCase();
    const problem = passwordProblem(password, clean);
    if (problem) throw new Error(problem);
    const hash = await hashPassword(password);
    return this.#transaction(async () => {
      const id = randomUUID();
      await this.#client.query('insert into users (id, email, display_name, password_hash) values ($1, $2, $3, $4)', [id, clean, displayName.trim(), hash]);
      await this.#audit('platform.user_created', {}, 'user', id);
      return id;
    });
  }

  async setUserStatus(email: string, status: 'active' | 'disabled', reason: string): Promise<void> {
    await this.#transaction(async () => {
      const { rows } = await this.#client.query<{ id: string }>('update users set status = $2 where email = $1 returning id', [email.trim().toLowerCase(), status]);
      const id = rows[0]?.id;
      if (!id) throw new Error('No account has that email address.');
      if (status === 'disabled') {
        await this.#client.query(`update sessions set revoked_at = now(), revoked_reason = 'account_disabled' where user_id = $1 and revoked_at is null`, [id]);
      }
      await this.#audit(status === 'disabled' ? 'platform.user_disabled' : 'platform.user_enabled', { reason }, 'user', id);
    });
  }

  /** Move every stored secret to the active keyring key. Safe to run again. */
  async rewrapSecrets(keyring: Keyring): Promise<number> {
    return this.#transaction(async () => {
      let moved = 0;
      const credentials = await this.#client.query<{ id: string; org_id: string; envelope: string }>(
        'select id, org_id, envelope from encrypted_credentials where envelope is not null and key_id <> $1 for update',
        [keyring.activeKeyId],
      );
      for (const c of credentials.rows) {
        const next = rewrap(keyring, c.envelope, secretContext.credential(c.org_id, c.id));
        await this.#client.query('update encrypted_credentials set envelope = $2, key_id = $3 where id = $1', [c.id, next, envelopeKeyId(next)]);
        moved++;
      }
      const beneficiaries = await this.#client.query<{ id: string; org_id: string; details_envelope: string }>(
        'select id, org_id, details_envelope from beneficiaries where key_id <> $1 for update',
        [keyring.activeKeyId],
      );
      for (const b of beneficiaries.rows) {
        const next = rewrap(keyring, b.details_envelope, secretContext.beneficiary(b.org_id, b.id));
        await this.#client.query('update beneficiaries set details_envelope = $2, key_id = $3 where id = $1', [b.id, next, envelopeKeyId(next)]);
        moved++;
      }
      const wallets = await this.#client.query<{ id: string; org_id: string; descriptor_envelope: string }>(
        'select id, org_id, descriptor_envelope from bitcoin_wallets where key_id <> $1 for update',
        [keyring.activeKeyId],
      );
      for (const w of wallets.rows) {
        const next = rewrap(keyring, w.descriptor_envelope, secretContext.bitcoinWallet(w.org_id, w.id));
        await this.#client.query('update bitcoin_wallets set descriptor_envelope = $2, key_id = $3 where id = $1', [w.id, next, envelopeKeyId(next)]);
        moved++;
      }
      const statements = await this.#client.query<{ ledger_account_id: string; org_id: string; account_envelope: string }>(
        'select ledger_account_id, org_id, account_envelope from statement_accounts where key_id <> $1 for update',
        [keyring.activeKeyId],
      );
      for (const s of statements.rows) {
        const next = rewrap(keyring, s.account_envelope, secretContext.statementAccount(s.org_id, s.ledger_account_id));
        await this.#client.query('update statement_accounts set account_envelope = $2, key_id = $3 where ledger_account_id = $1', [s.ledger_account_id, next, envelopeKeyId(next)]);
        moved++;
      }
      const totp = await this.#client.query<{ user_id: string; secret_envelope: string }>('select user_id, secret_envelope from user_totp for update');
      for (const t of totp.rows) {
        if (envelopeKeyId(t.secret_envelope) === keyring.activeKeyId) continue;
        await this.#client.query('update user_totp set secret_envelope = $2 where user_id = $1', [t.user_id, rewrap(keyring, t.secret_envelope, secretContext.totp(t.user_id))]);
        moved++;
      }
      await this.#audit('platform.secrets_rewrapped', { keyId: keyring.activeKeyId, count: moved });
      return moved;
    });
  }

  /** Check every audit chain. Returns the chains that are broken. */
  async verifyAudit(): Promise<{ chains: number; broken: { chain: string; seq: number; problem: string }[] }> {
    const { rows: chains } = await this.#client.query<{ chain: string }>('select distinct chain from audit_events order by chain');
    const broken: { chain: string; seq: number; problem: string }[] = [];
    for (const { chain } of chains) {
      const { rows } = await this.#client.query<{ broken_seq: string; problem: string }>('select broken_seq, problem from audit_chain_first_break($1)', [chain]);
      if (rows[0]) broken.push({ chain, seq: Number(rows[0].broken_seq), problem: rows[0].problem });
    }
    return { chains: chains.length, broken };
  }

  async #audit(action: string, detail: Record<string, unknown>, targetType?: string, targetId?: string): Promise<void> {
    await this.#client.query(`insert into audit_events (actor_type, actor_id, action, target_type, target_id, detail) values ('operator', $1, $2, $3, $4, $5)`, [
      this.#name,
      action,
      targetType ?? null,
      targetId ?? null,
      JSON.stringify(detail),
    ]);
  }

  async #transaction<T>(fn: () => Promise<T>): Promise<T> {
    await this.#client.query('begin');
    try {
      const result = await fn();
      await this.#client.query('commit');
      return result;
    } catch (err) {
      await this.#client.query('rollback');
      throw err;
    }
  }
}
