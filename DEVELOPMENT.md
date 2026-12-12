# Development

## Set up

You need Node.js 24.7 or newer (for its built-in Argon2) and the PostgreSQL 16+ server programs. On Windows, use WSL and keep the project inside the Linux file system.

```bash
npm ci --ignore-scripts
npm run build
npm run db:start
npm run db:migrate
npm run dev
```

`npm run db:start` creates a private PostgreSQL in `.data/`, listening on `127.0.0.1:54329` only, and writes `.env` and an encryption key with random values. It needs neither root nor Docker, and does not touch any PostgreSQL you already run. To start again from nothing, run `npm run db:stop`, then delete `.data/` and `.env`.

## Everyday commands

| Command | Does |
|---|---|
| `npm test` | All tests. The database must be started. |
| `npm run lint`, `npm run format` | Check, or fix, style and common mistakes |
| `npm run typecheck` | Type-check everything |
| `npm run db:stop` | Stop the local database |
| `npm run drill` | Back up, restore and compare the local database |
| `npm run operator -- --help` | Operator commands |

The API uses the built copy of `packages/core`, so run `npm run build` after changing it.

## Tests

API tests use a real PostgreSQL database, created for the run and dropped afterwards. They never use your development data. Accounts, invitations and codes go through the real API; a separate superuser connection is used only to look behind it or to play an attacker.

When you add a protection, remove it temporarily and make sure a test fails. A test that still passes is not testing it.

## Changing the database

Add the next numbered file in `apps/api/migrations`. Never edit one that has been applied anywhere; SOLVEN refuses to run if you do. A new table with tenant or personal data needs row-level security, a policy and explicit grants in the same migration.

## Secrets

Keep them in `.env` and the keyring file only. Both are ignored by git and readable only by you. Never put real credentials in tests, issues or commits.
