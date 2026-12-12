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
| Ledger | `packages/core/src/ledger.ts` (rules), `apps/api/src/ledger.ts` and migration 0003 (storage) | Built |
| Transaction Engine | `packages/core`: `policy`, `risk`, `transaction-state`; `apps/api/src/payments` | Built |
| Supply chain | `packages/core/src/invoice-match.ts`, `apps/api/src/supply.ts` | Built |
| Web interface | `apps/web` | Built for the parts above |
| Security | `apps/api/src/auth`, `security`, `organisations`, `controls.ts`, `audit*.ts` | Built |
| Integrations | `apps/api/src/payments/provider.ts` is the interface, `connections.ts` chooses one | A simulator, and Bitcoin |
| Bitcoin | `apps/api/src/bitcoin`, migration 0005 | Reads real and test networks; pays on the test network only |
| Bank statements | `apps/api/src/statements`, migration 0007 | Reads four file formats and compares them with the ledger |
| Bank connections | `apps/api/src/banks`, migration 0008 | Reads one test bank; `bank.ts` is the interface and has no way to pay |
| Observer | `apps/api/src/tracker.ts`, `alerts.ts`, migration 0006 | Follows payments, wallets and connected banks, raises alerts. No market data yet |
| Core, Intelligence | none | Not built |

## Rules that hold everywhere

1. **`packages/core` is pure.** It does no input or output and reads no clock, so every decision can be replayed from its inputs.
2. **AI never authorises.** Model output may become a proposal. The policy engine takes typed facts, never text, and agents cannot hold approval permissions.
3. **Missing information stops things.** A fact that could not be obtained yields `DATA_UNAVAILABLE`, never approval.
4. **Unknown is not failed.** A timeout leads to `OUTCOME_UNKNOWN`, which only reconciliation can resolve. SOLVEN asks again by itself, and never sends again.
5. **A change and its audit record share one transaction.**
6. **All organisation data goes through `inOrganisation`**, and the database enforces the same boundary again.

## A payment, step by step

1. **Propose.** The request carries an idempotency key, so sending it twice creates one payment. The rules are checked and the result is stored. Nothing moves.
2. **Review**, if the risk is high, by someone other than the proposer.
3. **Approve**, by one or two people who are not the proposer.
4. **Execute.** Every rule is checked again against current balances, limits, freezes and roles. "Executing" is saved before anything is sent.
5. **Record.** The ledger changes only when the provider confirms that the money moved. No clear answer means `OUTCOME_UNKNOWN`: the money stays set aside and nothing is resent.
6. **Reconcile.** SOLVEN asks the provider what happened, by itself or when someone presses the button, and records the answer once. See [ALERTS.md](ALERTS.md).

### When the owner signs elsewhere

A Bitcoin payment adds steps between 4 and 6. "Executing" prepares an unsigned payment instead of sending anything. The owner downloads it, signs it in their own wallet, and either sends it from there or returns it to SOLVEN, which checks that it is exactly the approved payment. Every rule is checked again at each of those steps. See [BITCOIN.md](BITCOIN.md).

## A request, step by step

1. Security headers, size limit and rate limit.
2. For changes: CSRF and origin checks, then the read-only switch.
3. The session is looked up by the hash of its token.
4. The body, parameters and query are validated against a strict schema.
5. `inOrganisation` opens a scoped transaction, then checks membership, permission and, where needed, a recent second factor.
6. The service makes its change and writes the audit event, and both commit together.
7. The response is checked against its schema before it is sent.

## Adding things later

- **A bank** becomes a `Bank` in `apps/api/src/banks`; see [BANK_CONNECTIONS.md](BANK_CONNECTIONS.md).
- **An AI provider or chain** becomes an adapter behind a shared interface. The core must not learn a vendor's name.
- **A statement format** becomes a reader in `apps/api/src/statements` that returns the same `Statement` as the others. Duplicates, matching and checks then work unchanged.
- **A background job** goes through an outbox table written in the same transaction as the change.
- **A new algorithm** becomes a suite in `apps/api/src/security/envelope.ts`; existing envelopes keep working.
