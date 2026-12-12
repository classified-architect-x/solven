# Disaster recovery

## What you must have

1. A recent database backup.
2. The keyring file, stored somewhere else.

The backup alone restores everything except stored credentials and authenticator secrets. The two kept together give whoever finds them every secret.

## Back up

```bash
pg_dump --format=custom --file=solven.dump "$MIGRATION_DATABASE_URL"
```

Use the owner connection. The restricted role sees no rows, so its backup would be empty. Encrypt backups, and keep at least one copy offline.

## Restore

```bash
psql "$ADMIN_URL" -c 'create database solven_restored owner solven_owner' \
  -c 'revoke all on database solven_restored from public' -c 'grant connect on database solven_restored to solven_app'
pg_restore --exit-on-error --single-transaction --dbname="$RESTORED_OWNER_URL" solven.dump
```

The `solven_owner` and `solven_app` roles must exist first. Then, before letting anyone in:

1. `npm run operator -- incident --reason "restored from backup"` freezes execution, stops changes and ends every restored session.
2. `npm run operator -- verify-audit` checks the audit chains.
3. Compare the latest audit hashes with any you exported.
4. Lift the switches with `read-only --off` and `unfreeze`.

Before lifting the freeze, reconcile every payment that was in flight with its provider. Never send one again from the restored state.

## Practise

`npm run drill` backs up the development database, restores it elsewhere, compares every table's row count, checks the audit chains and confirms the API role is still restricted.

| Date | Result | Data |
|---|---|---|
| 2026-12-12 | Passed, 4 seconds | 10 rows in 13 tables |
| 2026-12-12 | Passed, 5 seconds | 145 rows in 31 tables, including ledger and payments |
| 2026-12-12 | Passed, 1 second | After adding Bitcoin: 34 tables, nearly empty |
| 2026-12-12 | Passed, 2 seconds | After adding tracking: 37 tables, nearly empty |

That shows the procedure works. It says nothing about recovery time with real amounts of data.

## If something is wrong now

| Situation | First step |
|---|---|
| Suspicious activity | `npm run operator -- incident --reason "…"` |
| One account compromised | `npm run operator -- user-disable --email … --reason "…"` |
| Keyring exposed | Change the encryption key (see [DEPLOYMENT.md](DEPLOYMENT.md)), then replace every stored provider credential at its provider |
| Audit chain broken | Preserve the database as evidence, then restore a copy elsewhere to compare |
