import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const MIGRATIONS_DIR = fileURLToPath(new URL('../migrations/', import.meta.url));
const FILE_RE = /^(\d{4})_([a-z0-9_]+)\.sql$/;
/** Arbitrary fixed key: only one migration run may be active per database. */
const LOCK_KEY = 7_305_118_212;

export interface Migration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
  readonly checksum: string;
}

export async function loadMigrations(dir = MIGRATIONS_DIR): Promise<Migration[]> {
  const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
  const migrations: Migration[] = [];
  for (const file of files) {
    const m = FILE_RE.exec(file);
    if (!m) throw new Error(`Migration file name not understood: ${file}`);
    const sql = await readFile(`${dir}/${file}`, 'utf8');
    migrations.push({
      version: Number(m[1]),
      name: m[2] as string,
      sql,
      checksum: createHash('sha256').update(sql.replaceAll('\r\n', '\n')).digest('hex'),
    });
  }
  migrations.forEach((m, i) => {
    if (m.version !== i + 1) throw new Error(`Migrations must be numbered without gaps; expected ${i + 1}, found ${m.version}`);
  });
  return migrations;
}

/**
 * Apply outstanding migrations in order, each in its own transaction. Refuses
 * to continue if an applied migration was later edited or is missing from disk.
 */
export async function migrate(connectionString: string, log: (line: string) => void = () => {}): Promise<number> {
  const migrations = await loadMigrations();
  const client = new pg.Client({ connectionString, application_name: 'solven-migrate' });
  await client.connect();
  try {
    await client.query('select pg_advisory_lock($1)', [LOCK_KEY]);
    await client.query(`create table if not exists schema_migrations (
      version integer primary key,
      name text not null,
      checksum text not null,
      applied_at timestamptz not null default now()
    )`);
    await client.query('grant select on schema_migrations to solven_app');
    const { rows } = await client.query<{ version: number; checksum: string }>('select version, checksum from schema_migrations order by version');
    for (const applied of rows) {
      const onDisk = migrations[applied.version - 1];
      if (!onDisk) throw new Error(`The database has migration ${applied.version}, which this version of SOLVEN does not know.`);
      if (onDisk.checksum !== applied.checksum) {
        throw new Error(`Migration ${applied.version} was changed after it was applied. Add a new migration instead.`);
      }
    }
    const pending = migrations.slice(rows.length);
    for (const m of pending) {
      await client.query('begin');
      try {
        await client.query(m.sql);
        await client.query('insert into schema_migrations (version, name, checksum) values ($1, $2, $3)', [m.version, m.name, m.checksum]);
        await client.query('commit');
      } catch (err) {
        await client.query('rollback');
        throw err;
      }
      log(`applied ${String(m.version).padStart(4, '0')}_${m.name}`);
    }
    return pending.length;
  } finally {
    await client.end(); // also releases the advisory lock
  }
}
