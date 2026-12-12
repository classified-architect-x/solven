# Data model

The migrations in `apps/api/migrations` are the source of truth. They are applied in order, each in its own transaction. SOLVEN refuses to continue if an applied migration was edited afterwards.

## Tables today

| Table | Holds | Notes |
|---|---|---|
| `users` | Accounts | Email is stored in lower case and is unique |
| `sessions` | Signed-in sessions | Token hash only |
| `user_totp`, `recovery_codes` | Second factors | Secret encrypted, codes hashed |
| `organisations` | Tenants | |
| `organisation_members` | Who belongs, and their role | At least one owner, enforced by a deferred trigger |
| `organisation_invitations` | Open and past invitations | One open per address; token hash only |
| `audit_events` | What changed and who did it | Append-only, hash-chained |
| `security_events` | Failed sign-ins, refused access and similar | The API can add, never change |
| `platform_controls` | Platform-wide switches | One row; the API can only read it |
| `execution_freezes` | Freezes and their history | One active freeze per target |
| `encrypted_credentials` | Provider credentials | Ciphertext is erased on revocation |
| `schema_migrations` | Applied migrations | With checksums |

## Conventions

- Identifiers are random UUIDs. Times are `timestamptz`.
- Rules that must always hold are database constraints, not only application checks.
- Tables with tenant or personal data have row-level security. See [ADR 0003](docs/adr/0003-tenant-isolation.md).
- The API's role is granted individual columns for updates, so it cannot change, for example, who created a record.
- Roles and permissions are in code, not tables. See [ADR 0004](docs/adr/0004-code-defined-rbac.md).

## Still to come

Financial accounts, ledger accounts, journal entries and lines, transaction proposals, transactions, approvals, beneficiaries, exchange rates, providers and connections, external references, risk assessments, compliance checks, reconciliation records, AI model settings, agents and their execution records, notifications, monitoring subscriptions, and an event outbox.
