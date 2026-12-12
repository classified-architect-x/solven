# Build status

**Updated:** 2026-12-12 · **Stage of everything here:** development. Nothing has been tested with a real provider, security reviewed or made production ready. **SOLVEN cannot move real money yet.**

## Where we are

| Milestone | State |
|---|---|
| Foundation | Done, except that the automated checks have not yet run on GitHub |
| Security | Done; gaps listed below |
| Ledger, payments, approvals, reconciliation | Done, with a payment simulator |
| Supply chain | Done: orders, deliveries, invoice matching, payment proposals |
| Web interface | Done for everything above |
| Bitcoin, banks, other wallets | Not started; Bitcoin is next |
| AI providers and agents, market data, stocks, loans | Not started |

## Tests

Last full run: 2026-12-12, in Kali Linux (WSL) with Node 24.22 and PostgreSQL 18.7.

| Check | Result |
|---|---|
| Core tests | 107 passed, 0 failed |
| API tests, against a real PostgreSQL | 161 passed, 0 failed |
| Lint, type check, build | Passed |
| `npm audit`; package signatures | 0 known vulnerabilities; verified |
| Clean install from a fresh copy | Passed, and served the interface |
| Backup and restore drill | Passed with 145 rows in 31 tables |
| Deliberately removing 24 protections, one at a time | A test fails for each. Two gaps were found this way and now have tests. |
| Interface in a real browser | Sign-up, two-step set-up, payment, two approvals, lost answer and reconciliation, ledger, purchase order. All nine pages fit a phone screen. |

**Not run:** the GitHub Actions workflow, including Gitleaks and CodeQL. Load testing. Any independent security review. The interface has no automated tests yet, and delivery and invoice screens were not clicked through by hand.

**Found by tests and fixed:** a database time-out was reported as a general error, not as "nothing was done". Key rotation did not yet cover recipients' account numbers in its test.

## Known problems and limits

1. Payments go to a simulator. Real-money connections are refused in code: see [PRODUCTION_READINESS.md](PRODUCTION_READINESS.md).
2. No sanctions or fraud screening provider exists. A real payment would be held for that reason alone.
3. An accepted payment is confirmed only when someone presses "Ask the provider". Nothing checks automatically yet.
4. Currency exchange exists in the core library but cannot be used in a payment.
5. The daily limit counts each account separately and uses UTC days.
6. Rate limits are counted per process.
7. Email addresses are not verified and no email is sent, so invitation tokens are passed on by hand.
8. Guessing on purpose can keep someone's account paused, for up to 15 minutes at a time.
9. Nothing alerts anyone about security events or unknown payment outcomes.
10. Old sessions and security events are never deleted.
11. There is no container image.

## Waiting on people

| Needed | For |
|---|---|
| Approval of GitHub's `workflow` permission | Adding the automated checks to the repository |
| Branch protection switched on in GitHub settings | Enforcing review; steps are in [DEPLOYMENT.md](DEPLOYMENT.md) |
| A test-network Bitcoin wallet | Testing the Bitcoin connection |
| An account with a bank or payment company that offers an API | Any connection to ordinary currencies |
| Legal advice for the countries involved | Any use for other people's payments |
| An AI provider key | Testing agents against a real model |

## Next

1. Read-only Bitcoin: addresses, balances, confirmations and fees from the public network, with the source and time shown.
2. Bitcoin payments on the test network: SOLVEN prepares, the owner signs in their own wallet, SOLVEN tracks confirmations.
3. Automatic reconciliation in the background, and alerts for unknown outcomes.
4. One payment company's sandbox.
