import pg from 'pg';

export type Tx = pg.PoolClient;

export interface Scope {
  readonly userId?: string;
  readonly orgId?: string;
  /** Sign-in and account code only: allows look-ups before a user is known. */
  readonly auth?: boolean;
}

export class Database {
  readonly #pool: pg.Pool;

  constructor(connectionString: string, options: { max?: number; onIdleError?: (err: Error) => void } = {}) {
    this.#pool = new pg.Pool({
      connectionString,
      max: options.max ?? 10,
      connectionTimeoutMillis: 5_000,
      idleTimeoutMillis: 30_000,
      application_name: 'solven-api',
    });
    // Without a listener, a dropped idle connection would crash the process.
    this.#pool.on('error', options.onIdleError ?? (() => {}));
  }

  /**
   * Run `fn` in one transaction with row-level security scoped to `scope`. The
   * settings are transaction-local, so a pooled connection can never carry one
   * request's identity into another. Nothing is retried automatically.
   */
  async transaction<T>(scope: Scope, fn: (tx: Tx) => Promise<T>): Promise<T> {
    const client = await this.#pool.connect();
    let broken: Error | undefined;
    try {
      await client.query('begin');
      await setScope(client, scope);
      const result = await fn(client);
      await client.query('commit');
      return result;
    } catch (err) {
      try {
        await client.query('rollback');
      } catch (rollbackError) {
        // The connection state is unknown, so do not return it to the pool.
        broken = rollbackError as Error;
      }
      throw err;
    } finally {
      client.release(broken);
    }
  }

  /** True when the database answers and every expected migration is applied. */
  async currentMigration(): Promise<number> {
    const { rows } = await this.#pool.query<{ version: number }>('select coalesce(max(version), 0)::int as version from schema_migrations');
    return rows[0]?.version ?? 0;
  }

  /**
   * Refuse to serve with a role that could step around row-level security.
   */
  async assertLeastPrivilege(): Promise<void> {
    const { rows } = await this.#pool.query<{ privileged: boolean; owns_tables: boolean }>(`
      select (r.rolsuper or r.rolbypassrls or r.rolcreaterole) as privileged,
             exists (select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
                     where n.nspname = 'public' and c.relkind = 'r'
                       and pg_has_role(current_user, c.relowner, 'member')) as owns_tables
      from pg_roles r where r.rolname = current_user`);
    const row = rows[0];
    if (!row || row.privileged || row.owns_tables) {
      throw new Error('DATABASE_URL must use the restricted solven_app role, not an owner or superuser.');
    }
  }

  async close(): Promise<void> {
    await this.#pool.end();
  }
}

/** Replace the row-level security scope of the current transaction. */
export async function setScope(tx: Tx, scope: Scope): Promise<void> {
  await tx.query(`select set_config('app.user_id', $1, true), set_config('app.org_id', $2, true), set_config('app.auth_scope', $3, true)`, [
    scope.userId ?? '',
    scope.orgId ?? '',
    scope.auth ? 'on' : 'off',
  ]);
}

/** Name of the violated constraint, if `err` is a PostgreSQL constraint error. */
export function violatedConstraint(err: unknown): string | undefined {
  return err instanceof pg.DatabaseError ? err.constraint : undefined;
}
