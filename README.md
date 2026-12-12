# SOLVEN

Open-source financial infrastructure: a bridge between the accounts, wallets and supply chains people already have. SOLVEN never holds money. AI may analyse and propose, but only fixed rules and people can authorise.

> **Early development.** SOLVEN cannot move real money. It can show a real Bitcoin wallet, but payments work only in a simulator and with Bitcoin test coins, which are worth nothing. The bank it can read is a test bank with made-up money. It has had no independent security review. Do not store real financial data in it.

## What works today

| Area | State |
|---|---|
| Double-entry ledger in 16 currencies, including Bitcoin, and two kinds of test money | Working and tested |
| Payments and transfers: rules, limits, separate approvers, reconciliation | Working and tested, with a simulator |
| Bitcoin: view wallets and the network | Working and tested, for real Bitcoin and the test network |
| Bitcoin: pay by signing in your own wallet | Working and tested, **test coins only** |
| Automatic tracking of open payments, with alerts | Working and tested |
| Bank statements: import CSV, OFX, camt.053 and MT940 files, compare them with the ledger | Working and tested, with made-up files |
| Reading a bank directly | Working and tested, with **one test bank** (Investec, South Africa) |
| Supply chain: purchase orders, deliveries, three-way invoice matching | Working and tested |
| Accounts, sessions, two-step verification | Working and tested |
| Organisations, roles, invitations, tenant isolation | Working and tested |
| Audit trail, emergency controls, encrypted credentials | Working and tested |
| AI providers and agents | Not started |
| Real bank accounts, paying through a bank, stocks, loans, market data | Not started |
| Web interface | Working, for everything above |

[SOLVEN_BUILD_STATUS.md](SOLVEN_BUILD_STATUS.md) has the detail, including known problems. [ROADMAP.md](ROADMAP.md) has the order of work.

## Try it

You need Linux, macOS or WSL, Node.js 24.7 or newer, and PostgreSQL 16 or newer installed. It does not have to be running: SOLVEN starts a private copy for development.

```bash
npm ci --ignore-scripts
npm run build
npm run db:start      # creates a local database and a .env with random passwords
npm run db:migrate
npm run dev           # then open http://localhost:8400
```

Create an account, turn on two-step verification, and follow "Getting started" on the first page. Run the tests with `npm test`. The API describes itself at `/openapi.json`.

## How it is arranged

```
packages/core   pure financial rules: no network, database or clock
apps/api        HTTP API, database migrations and operator commands
apps/web        web interface, served by the API
docs/adr        why things are the way they are
scripts         local database, database roles, backup drill
```

## Documentation

- **Build and contribute:** [DEVELOPMENT.md](DEVELOPMENT.md), [CONTRIBUTING.md](CONTRIBUTING.md), [ARCHITECTURE.md](ARCHITECTURE.md), [DATA_MODEL.md](DATA_MODEL.md), [API_DOCUMENTATION.md](API_DOCUMENTATION.md)
- **Run:** [DEPLOYMENT.md](DEPLOYMENT.md), [BANK_STATEMENTS.md](BANK_STATEMENTS.md), [BANK_CONNECTIONS.md](BANK_CONNECTIONS.md), [BITCOIN.md](BITCOIN.md), [ALERTS.md](ALERTS.md), [DISASTER_RECOVERY.md](DISASTER_RECOVERY.md), [PRODUCTION_READINESS.md](PRODUCTION_READINESS.md), [PRIVACY.md](PRIVACY.md)
- **Security:** [SECURITY.md](SECURITY.md), [SECURITY_ARCHITECTURE.md](SECURITY_ARCHITECTURE.md), [THREAT_MODEL.md](THREAT_MODEL.md)

## Licence

[Apache 2.0](LICENSE). Nothing here is financial, investment or legal advice.
