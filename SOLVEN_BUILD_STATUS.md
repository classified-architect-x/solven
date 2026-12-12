# Build status

**Updated:** 2026-12-12 · **Stage of everything here:** development. Nothing is sandbox tested with a provider, security reviewed or production ready.

## Where we are

| Milestone | State |
|---|---|
| 1. Foundation | Done, except that the automated checks have not yet run on GitHub |
| 2. Security foundation | Done; gaps listed below |
| 3. Financial foundation | Started: the rules exist as tested library code, with no storage or API |
| 4–11 | Not started |

## What works

- **Core library** (existed before this stretch; layout changes only): money, currencies, exchange rates, fees, ledger rules, transaction states, risk rules, permissions, transfer policy engine.
- **Accounts:** registration, sign-in, sessions, password change, two-step verification, recovery codes, limits on guessing.
- **Organisations:** roles, invitations, and isolation enforced by both the application and the database.
- **Records:** hash-chained audit trail that detects edits, and separate security events.
- **Emergency controls:** platform freeze, read-only mode, incident mode, and freezes per organisation, provider, account or agent.
- **Credentials:** encrypted storage, replacement, revocation and key rotation.
- **Operations:** migrations, operator commands, local database, backup drill.

## Tests

Last full run: 2026-12-12, on a clean copy of the project in Kali Linux (WSL) with Node 24.22 and PostgreSQL 18.7.

| Check | Result |
|---|---|
| Core tests | 93 passed, 0 failed |
| API tests, against a real PostgreSQL | 118 passed, 0 failed |
| Lint, type check, build | Passed |
| `npm audit`; package signatures | 0 known vulnerabilities; verified |
| Backup and restore drill | Passed with 10 rows in 13 tables |
| Deliberately removing 14 protections, one at a time | A test fails for each. At first 12 of 14 did: one gap needed a new test, and one was covered by a second layer. |

**Found by a failed test:** when the test machine froze for 10 seconds, the database cancelled a change and the API reported a general error instead of saying that nothing was done. It now answers `SERVICE_BUSY`, with a test.

**Not run:** the GitHub Actions workflow, including Gitleaks and CodeQL. Load testing. Any independent security review.

## Known problems and limits

1. **Freezes are not enforced on transactions,** because nothing executes transactions yet. Read-only mode is enforced.
2. **A reviewed high-risk transfer could never proceed.** The policy engine returns `REVIEW_REQUIRED` for any high-risk transfer and has no input saying that a review was completed. This must be solved when transactions are stored.
3. Rate limits are counted per process.
4. Email addresses are not verified and no email is sent, so invitation tokens are passed on by hand.
5. Guessing on purpose can keep someone's account paused, for up to 15 minutes at a time.
6. Nothing alerts anyone about security events.
7. Old sessions and security events are never deleted.
8. Passwords are not checked against a breach database.
9. There is no container image.

## Waiting on people

| Needed | For |
|---|---|
| Branch protection switched on in GitHub settings | Enforcing review; steps are in [DEPLOYMENT.md](DEPLOYMENT.md) |
| An AI provider key | Testing milestone 4 against a real model |
| Provider accounts, and legal and regulatory advice | Any bank, brokerage or payment connection |

## Commands used to verify

`npm ci --ignore-scripts`, `npm run build`, `npm run db:start`, `npm run db:migrate`, `npm run lint`, `npm run typecheck`, `npm audit --audit-level=moderate`, `npm audit signatures`, `npm test`, `npm run drill`, `npm run operator -- controls`

## Files

Added in this stretch: `apps/api`, `docs/adr`, `scripts`, `.github`, `biome.json`, `.npmrc`, `.nvmrc`, `.env.example` and the documents in the top folder. Changed: `package.json`, `package-lock.json`, and the layout of files in `packages/core`.

## Next

1. Migration 0003: financial accounts, ledger accounts, journal entries and lines. Balance and immutability are enforced by the database.
2. Transactions with an idempotency key, full state history and stored policy results.
3. Approvals where the approver is never the initiator, and an input that records a completed review.
4. A simulated execution adapter, clearly labelled as simulated, that can time out so `OUTCOME_UNKNOWN` and reconciliation are really exercised.
5. Enforce freezes before execution.
