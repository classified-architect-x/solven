import { randomBytes } from 'node:crypto';
import pg from 'pg';
import type { TestProject } from 'vitest/node';
import { migrate } from '../../src/migrate.js';

declare module 'vitest' {
  interface ProvidedContext {
    appUrl: string;
    ownerUrl: string;
    adminUrl: string;
  }
}

function withDatabase(variable: string, database: string): string {
  const value = process.env[variable];
  if (!value) throw new Error(`${variable} is not set. Run "npm run db:start" first; see DEVELOPMENT.md.`);
  const url = new URL(value);
  url.pathname = `/${database}`;
  return url.href;
}

/**
 * Creates a throw-away database for the run and drops it afterwards. The
 * development database is never touched.
 */
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const name = `solven_test_${randomBytes(6).toString('hex')}`;
  const admin = new pg.Client({ connectionString: withDatabase('TEST_ADMIN_DATABASE_URL', 'postgres') });
  await admin.connect();
  await admin.query(`create database ${name} owner solven_owner`);
  await admin.query(`revoke all on database ${name} from public`);
  await admin.query(`grant connect on database ${name} to solven_app`);
  const ownerUrl = withDatabase('MIGRATION_DATABASE_URL', name);
  await migrate(ownerUrl);
  project.provide('ownerUrl', ownerUrl);
  project.provide('appUrl', withDatabase('DATABASE_URL', name));
  project.provide('adminUrl', withDatabase('TEST_ADMIN_DATABASE_URL', name));
  return async () => {
    await admin.query(`drop database if exists ${name} with (force)`);
    await admin.end();
  };
}
