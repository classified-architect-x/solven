import { existsSync } from 'node:fs';
import { setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.js';
import { Database } from './db.js';
import { buildApp } from './http/app.js';
import { loadMigrations } from './migrate.js';
import { loadKeyring } from './security/envelope.js';

// Node gives up on an address after 250 ms by default, which is shorter than the
// round trip from many countries to the services SOLVEN reads from.
setDefaultAutoSelectFamilyAttemptTimeout(5_000);

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  const keyring = await loadKeyring(config.keyringFile);
  const db = new Database(config.databaseUrl, {
    onIdleError: (err) => console.error(JSON.stringify({ level: 'error', msg: 'idle database connection lost', reason: err.message })),
  });

  await db.assertLeastPrivilege();
  const [applied, expected] = [await db.currentMigration(), (await loadMigrations()).length];
  if (applied !== expected) throw new Error(`The database is at migration ${applied} but this version needs ${expected}. Run: npm run db:migrate`);

  const webRoot = fileURLToPath(new URL('../../web/dist/', import.meta.url));
  const hasWeb = existsSync(webRoot);
  const app = await buildApp({ config, db, keyring, ...(hasWeb ? { webRoot } : {}) });
  if (!hasWeb) app.log.warn('the web interface has not been built, so only the API is available');
  await app.listen({ host: config.host, port: config.port });

  let stopping = false;
  const stop = (signal: string) => {
    if (stopping) return;
    stopping = true;
    app.log.info({ signal }, 'shutting down');
    // Finish in-flight requests, but never hang forever.
    setTimeout(() => process.exit(1), 15_000).unref();
    app
      .close()
      .then(() => db.close())
      .then(() => process.exit(0))
      .catch((err: unknown) => {
        app.log.error({ reason: (err as Error).message }, 'shutdown failed');
        process.exit(1);
      });
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
}

main().catch((err: unknown) => {
  // Message only: a stack or nested error could include connection details.
  console.error(`SOLVEN could not start: ${err instanceof Error ? err.message : 'unknown error'}`);
  process.exit(1);
});
