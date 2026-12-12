# Roadmap

In order. Each step must work and be tested before the next begins. There are no dates.

1. ~~Foundation: repository, database, configuration~~
2. ~~Security: accounts, roles, tenant isolation, audit, emergency controls~~
3. ~~Financial foundation: ledger, payments, approvals, reconciliation, with a simulator~~
4. ~~Supply chain: orders, deliveries, invoice matching~~
5. ~~Web interface for all of the above~~
6. ~~Bitcoin: view wallets and the network; prepare test-network payments that the owner signs in their own wallet~~
7. **Next: checking by itself.** Follow open payments in the background, and alert a person when something is wrong.
8. **Banks.** One payment company's sandbox first, then account balances and statements, then reconciliation against real statements.
9. **More wallets and currencies.** One network at a time, because each behaves differently.
10. **AI infrastructure and agents.** Bring your own key. Agents can read and propose, never approve.
11. **Market data and intelligence.** With a source and time on every figure.
12. **Stocks, investments and loans.** Through the owner's own broker or lender: read-only first, then practice accounts.
13. **Hardening and first release.** Load and recovery testing, alerts, container image, independent security review.

Real money stays off for each connection until [PRODUCTION_READINESS.md](PRODUCTION_READINESS.md) is complete for it.

## Research, not promises

Formal verification of policies, privacy-preserving computation, zero-knowledge proofs, decentralised identity, tokenised assets, post-quantum signatures for approvals, and verifiable AI output.
