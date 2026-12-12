# Build status

**Updated:** 2026-12-12 · **Stage of everything here:** development. Nothing has been security reviewed or made production ready. Bitcoin balances and transactions have been read from the real networks; no payment has been sent through a real network or provider. **SOLVEN cannot move real money yet.**

## Where we are

| Milestone | State |
|---|---|
| Foundation | Done, except that the automated checks have not yet run on GitHub |
| Security | Done; gaps listed below |
| Ledger, payments, approvals, reconciliation | Done, with a payment simulator |
| Supply chain | Done: orders, deliveries, invoice matching, payment proposals |
| Web interface | Done for everything above |
| Bitcoin | Done: view wallets and networks, real and test. Payments signed in the owner's wallet, with test coins only |
| Banks, other wallets | Not started |
| AI providers and agents, market data, stocks, loans | Not started |

## Tests

Last full run: 2026-12-12, in Kali Linux (WSL) with Node 24.22 and PostgreSQL 18.7.

| Check | Result |
|---|---|
| Core tests | 112 passed, 0 failed |
| API tests, against a real PostgreSQL | 247 passed, 0 failed. 86 of them are for Bitcoin |
| Lint, type check, build | Passed |
| `npm audit`; package signatures | 0 known vulnerabilities; verified |
| Clean install from a fresh copy | Passed before Bitcoin was added; not repeated since |
| Bitcoin against official examples | Addresses match BIP 84, checksums match BIP 380 |
| Bitcoin payments against a second, unrelated library | 25 of 25 agreed on addresses, amounts, fees, signatures and ids |
| Reading the real networks | Both networks, a known wallet and a 2009 payment read correctly; two sources agreed; 40 recent transactions gave the right id |
| Backup and restore drill | Passed with 34 tables, on a nearly empty database |
| Deliberately removing protections, one at a time | 24 earlier ones and 40 for Bitcoin. A test fails for each |
| Interface in a real browser | Earlier: sign-up, two-step set-up, payment, approvals, reconciliation, ledger, purchase order. Now: linking wallets, a refused private key, and a whole Bitcoin payment on a pretend network. The Bitcoin page and payment record fit a phone screen |

**Not run:** a Bitcoin payment on the real test network, which needs a person with a wallet and free test coins; [BITCOIN.md](BITCOIN.md) has the steps. The GitHub Actions workflow, including Gitleaks and CodeQL. Load testing. Any independent security review. The interface has no automated tests yet, and delivery and invoice screens were not clicked through by hand.

**Found and fixed while adding Bitcoin:**

- A payment could be sent after its recipient's account number was changed, on the old approval. It now stops.
- Linking a wallet did not ask for a fresh second factor. An existing test caught it.
- Node gives up on a server after a quarter of a second, which is too short for distant ones. It made one of the two Bitcoin sources unreachable.
- A replaced payment's fee was taken from one source. All must now agree.

One wallet test failed once while the computer was short of memory, during a run that was meant to fail for another reason. It has passed in every run since, and the cause was not found.

## Known problems and limits

1. Ordinary payments go to a simulator, and Bitcoin payments use test coins. Real-money connections are refused in code: see [PRODUCTION_READINESS.md](PRODUCTION_READINESS.md).
2. No sanctions or fraud screening provider exists. A real payment would be held for that reason alone.
3. An open payment is followed up only when someone presses "Ask the provider" or "Check the network". Nothing checks automatically yet.
4. Currency exchange exists in the core library but cannot be used in a payment.
5. The daily limit counts each account separately and uses UTC days.
6. Rate limits are counted per process.
7. Email addresses are not verified and no email is sent, so invitation tokens are passed on by hand.
8. Guessing on purpose can keep someone's account paused, for up to 15 minutes at a time.
9. Nothing alerts anyone about security events or unknown payment outcomes.
10. Old sessions and security events are never deleted.
11. There is no container image.
12. Bitcoin has limits of its own, listed in [BITCOIN.md](BITCOIN.md).

## Waiting on people

| Needed | For |
|---|---|
| Approval of GitHub's `workflow` permission | Adding the automated checks to the repository |
| Branch protection switched on in GitHub settings | Enforcing review; steps are in [DEPLOYMENT.md](DEPLOYMENT.md) |
| Someone with a test wallet and free test coins | The first payment on the real test network |
| An account with a bank or payment company that offers an API | Any connection to ordinary currencies |
| Legal advice for the countries involved | Any use for other people's payments |
| An AI provider key | Testing agents against a real model |

## Next

1. Follow open payments automatically in the background, and alert a person about unknown outcomes and critical events.
2. One payment company's sandbox.
