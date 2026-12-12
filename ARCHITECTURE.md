# Architecture

SOLVEN is one Node.js application backed by PostgreSQL. The reasoning is in [ADR 0001](docs/adr/0001-modular-monolith.md).

```
        browser or script                    operator
               │ https                          │ command line
               ▼                                ▼
   ┌───────────────────────────┐     ┌────────────────────┐
   │ apps/api                  │     │ apps/api/src/cli   │
   │  http → services          │     └─────────┬──────────┘
   │         │                 │               │
   │         ├─ packages/core  │               │
   └─────────┼─────────────────┘               │
             │ solven_app (restricted)         │ solven_owner
             ▼                                 ▼
   ┌─────────────────────────────────────────────────────┐
   │ PostgreSQL: row-level security, append-only audit   │
   └─────────────────────────────────────────────────────┘
```

## Modules

| Module in the brief | Where | State |
|---|---|---|
| Financial Engine | `packages/core`: `money`, `fx`, `fees`, `rounding` | Built |
| Ledger | `packages/core/src/ledger.ts` has the rules | Storage not built |
| Transaction Engine | `packages/core`: `transaction-state`, `policy`, `risk` have the rules | Storage and execution not built |
| Security | `apps/api/src/auth`, `security`, `organisations`, `controls.ts`, `audit*.ts` | Built |
| Core, Intelligence, Observer, Integrations | none | Not built |

## Rules that hold everywhere

1. **`packages/core` is pure.** It does no input or output and reads no clock, so every decision can be replayed from its inputs.
2. **AI never authorises.** Model output may become a proposal. The policy engine takes typed facts, never text, and agents cannot hold approval permissions.
3. **Missing information stops things.** A fact that could not be obtained yields `DATA_UNAVAILABLE`, never approval.
4. **Unknown is not failed.** A timeout leads to `OUTCOME_UNKNOWN`, which only reconciliation can resolve. There is no automatic retry.
5. **A change and its audit record share one transaction.**
6. **All organisation data goes through `inOrganisation`**, and the database enforces the same boundary again.

## A request, step by step

1. Security headers, size limit and rate limit.
2. For changes: CSRF and origin checks, then the read-only switch.
3. The session is looked up by the hash of its token.
4. The body, parameters and query are validated against a strict schema.
5. `inOrganisation` opens a scoped transaction, then checks membership, permission and, where needed, a recent second factor.
6. The service makes its change and writes the audit event, and both commit together.
7. The response is checked against its schema before it is sent.

## Adding things later

- **An AI provider, bank or chain** becomes an adapter behind a shared interface. The core must not learn a vendor's name.
- **A background job** goes through an outbox table written in the same transaction as the change.
- **A new algorithm** becomes a suite in `apps/api/src/security/envelope.ts`; existing envelopes keep working.
