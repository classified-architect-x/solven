# Deployment

> SOLVEN is not ready for production use. This describes how to run it safely for evaluation. There is no container image yet.

## What you need

- Node.js 24.7+ and PostgreSQL 16+
- A reverse proxy that provides https and, if you want its addresses recorded, sets `X-Forwarded-For`
- A place for the keyring file that is separate from the database and its backups

## Steps

1. Create the two database roles once, as a superuser, with long random passwords:

   ```bash
   psql "$ADMIN_URL" -v owner_pw="$OWNER_PASSWORD" -v app_pw="$APP_PASSWORD" -f scripts/roles.sql
   psql "$ADMIN_URL" -c 'create database solven owner solven_owner' -c 'revoke all on database solven from public' -c 'grant connect on database solven to solven_app'
   ```

2. Create the keyring file with mode `600`, in the format shown in [.env.example](.env.example). **Back it up separately. Without it, stored credentials and authenticator secrets cannot be recovered.**
3. Set the variables in `.env.example`, with `SOLVEN_ENV=production` and an https `PUBLIC_ORIGIN`.
4. Build, then migrate using the owner connection: `npm ci --ignore-scripts && npm run build && npm run db:migrate`
5. Start the API **without** `MIGRATION_DATABASE_URL` in its environment.
6. Create the first account: `npm run operator -- user-create --email you@example.com --name "Your name"`

SOLVEN refuses to start if the configuration is incomplete, production lacks https, the keyring can be read by others, the database needs migrating, or it was given a privileged database role.

## Health checks

- `/health/live`: the process is running. Restart it if this fails.
- `/health/ready`: the database is reachable and up to date. Stop sending traffic if this fails, but do not restart; the API reconnects by itself. It also says whether automatic tracking is `on`, `late`, `paused` or `off`. Let an outside service check it and warn you when it does not answer or says `late`: a stopped SOLVEN cannot warn anyone.

## Upgrading

Back up, stop the API, migrate, start the new version. There are no automatic down-migrations: to go back, restore the backup.

## Changing the encryption key

Add a new key to the keyring and make it `active`, restart the API, run `npm run operator -- rewrap-secrets`, and check that it reports no errors. Only then remove the old key. Backups made earlier still need the old one.

## Protecting the repository

On GitHub, protect `main`: require a pull request, one review and the CI checks, and block force pushes. Require a code owner's review for `packages/core`, `apps/api/migrations`, `apps/api/src/security`, `apps/api/src/auth` and `apps/api/src/organisations`.
