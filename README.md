# SOLVEN

Open-source financial infrastructure in which AI may analyse and propose, but only deterministic rules and people can authorise.

> **Early development.** SOLVEN cannot move real money: it has no live bank, payment, trading or blockchain connection. It has had no independent security review. Do not store real financial data in it.

## What works today

| Area | State |
|---|---|
| Money arithmetic, exchange-rate conversion, fees, ledger rules, transaction states, transfer policy engine | Library code with tests, not yet connected to the API |
| Accounts, sessions, two-step verification | Working and tested |
| Organisations, roles, invitations, tenant isolation | Working and tested |
| Audit trail, emergency controls, encrypted credentials | Working and tested |
| Stored ledger, transactions and approvals | Not started |
| AI providers and agents | Not started |
| Bank, Bitcoin and market data connections | Not started |
| Web interface | Not started |

[SOLVEN_BUILD_STATUS.md](SOLVEN_BUILD_STATUS.md) has the detail, including known problems. [ROADMAP.md](ROADMAP.md) has the order of work.

## Try it

You need Linux, macOS or WSL, Node.js 24.7 or newer, and PostgreSQL 16 or newer installed. It does not have to be running: SOLVEN starts a private copy for development.

```bash
npm ci --ignore-scripts
npm run build
npm run db:start      # creates a local database and a .env with random passwords
npm run db:migrate
npm run dev           # http://127.0.0.1:8400
```

Check it with `curl http://127.0.0.1:8400/health/ready`, and run the tests with `npm test`. The API describes itself at `/openapi.json`.

## How it is arranged

```
packages/core   pure financial rules: no network, database or clock
apps/api        HTTP API, database migrations and operator commands
docs/adr        why things are the way they are
scripts         local database, database roles, backup drill
```

## Documentation

- **Build and contribute:** [DEVELOPMENT.md](DEVELOPMENT.md), [CONTRIBUTING.md](CONTRIBUTING.md), [ARCHITECTURE.md](ARCHITECTURE.md), [DATA_MODEL.md](DATA_MODEL.md), [API_DOCUMENTATION.md](API_DOCUMENTATION.md)
- **Run:** [DEPLOYMENT.md](DEPLOYMENT.md), [DISASTER_RECOVERY.md](DISASTER_RECOVERY.md), [PRIVACY.md](PRIVACY.md)
- **Security:** [SECURITY.md](SECURITY.md), [SECURITY_ARCHITECTURE.md](SECURITY_ARCHITECTURE.md), [THREAT_MODEL.md](THREAT_MODEL.md)

## Licence

[Apache 2.0](LICENSE). Nothing here is financial, investment or legal advice.
