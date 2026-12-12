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
| `ledger_accounts`, `account_balances` | Accounts and running totals | Totals are written only by a trigger |
| `journal_entries`, `journal_lines` | Posted entries | Must balance, cannot overdraw, never change. `happened_on` is the real day, if not the day of posting |
| `transfer_limits` | Payment limits per currency | Each change adds a version; none means nothing may move |
| `beneficiaries` | Recipients and suppliers | Account number encrypted. Changing it starts a new version, which ends earlier approvals |
| `transactions` | Payments and transfers | Unique idempotency key per organisation |
| `transaction_events`, `transaction_transitions` | Full history, and the allowed paths | Append-only; the state must match the history. Without a person, only an outcome can be recorded |
| `policy_evaluations`, `transaction_approvals` | Which rules were checked, who approved | Append-only; nobody approves their own |
| `purchase_orders`, `purchase_order_lines` | What was ordered | Approver is never the creator |
| `deliveries`, `delivery_lines` | What arrived | |
| `invoices`, `invoice_lines` | What was billed | One number per supplier; only matched invoices can be paid |
| `bitcoin_wallets` | Wallets to watch | Public descriptor, encrypted; no private keys. Real and test wallets cannot be mixed |
| `bitcoin_payments`, `bitcoin_payment_coins` | Payments prepared for signing, and the coins they use | Must equal the approved payment; test network only; a coin is in one unfinished payment at a time; steps cannot be undone |
| `statements`, `statement_lines` | Bank statements, from files or read directly | Lines never change and go only with their statement, newest first. Without a person, only what came from a bank |
| `statement_accounts` | Which bank account a ledger account is, and how its CSV files are laid out | Account number encrypted |
| `statement_matches`, `statement_match_entries` | Which bank lines and ledger lines are the same money | Both sides equal, same account; a ledger line is used once; an undone match stays undone |
| `bank_connections` | Connected banks | Test banks only; keys are in `encrypted_credentials` and erased on disconnecting |
| `bank_feeds` | Which bank account is read into which ledger account, and how it went | Test currencies only; one each way |
| `alerts`, `alert_kinds` | What needs attention, and how serious each kind is | One open alert per cause; lasting ones close by themselves; never deleted |
| `tracker_status` | When automatic tracking last finished | One row |
| `simulated_payments` | What the simulator was told | No real money |
| `schema_migrations` | Applied migrations | With checksums |

## Conventions

- Identifiers are random UUIDs. Times are `timestamptz`.
- Rules that must always hold are database constraints, not only application checks.
- Tables with tenant or personal data have row-level security. See [ADR 0003](docs/adr/0003-tenant-isolation.md).
- The API's role is granted individual columns for updates, so it cannot change, for example, who created a record.
- Roles and permissions are in code, not tables. See [ADR 0004](docs/adr/0004-code-defined-rbac.md).

## Still to come

Exchange rates, compliance checks, AI model settings, agents and their runs, and notifications for each person.
