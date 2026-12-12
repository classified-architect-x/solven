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
| Automatic tracking and alerts | Done: follows open payments and wallets, alerts inside SOLVEN, optional short messages to one outside address |
| Bank statements | Done: imports CSV, OFX, camt.053 and MT940 files, compares them with the ledger, matches and records lines, raises alerts |
| Reading a bank directly | Done for one test bank (Investec, South Africa): accounts, transactions and balances, every 4 hours, in test money |
| Real bank accounts, paying through a bank, other wallets | Not started |
| AI providers and agents, market data, stocks, loans | Not started |

## Tests

Last full run: 2026-12-12, in Kali Linux (WSL) with Node 24.22 and PostgreSQL 18.7.

| Check | Result |
|---|---|
| Core tests | 112 passed, 0 failed |
| API tests, against a real PostgreSQL | 383 passed, 0 failed |
| Lint, type check, build | Passed |
| `npm audit`; package signatures | 0 known vulnerabilities; verified |
| Clean install from a fresh copy | Passed before Bitcoin, tracking, statements and banks were added; not repeated since |
| Bitcoin against official examples | Addresses match BIP 84, checksums match BIP 380 |
| Bitcoin payments against a second, unrelated library | 25 of 25 agreed on addresses, amounts, fees, signatures and ids |
| Reading the real networks | Both networks, a known wallet and a 2009 payment read correctly; two sources agreed; 40 recent transactions gave the right id |
| Statement readers against damaged files | 80,000 randomly damaged files and 13 extreme ones: each read consistently or refused cleanly, after three faults were fixed |
| Statement readers against 96 sample files from three unrelated open-source projects | No crash. 24 were read. The others were refused or asked about: mostly fragments, investment accounts, several accounts in one file, and numbers changed so that they no longer add up. The refusals were checked by kind, not one by one |
| OFX and MT940 readers against two unrelated readers | Same days and amounts in all 16 files that both could read. The others could not read 4 that SOLVEN can. camt.053 and CSV were not compared |
| Reading the real Investec test bank | 166 transactions with opening and closing balance, equal to a separate calculation from the bank's raw answer. Read again without doubling. No key in the log. Done on one evening only, so how its data changes from day to day has not been seen |
| A statement of 20,000 lines with 6,000 matches | Imported in under 6 seconds |
| Backup and restore drill | Passed with 44 tables, on a nearly empty database |
| Deliberately removing protections, one at a time | 24 at first, 40 for Bitcoin, 25 for tracking, 94 for bank statements and 66 for bank connections. A test fails for each. Twelve were found to need a better test, and have it |
| Interface in a real browser | Earlier: sign-up, two-step set-up, payment, approvals, reconciliation, ledger, purchase order. Now: linking wallets, a refused private key, and a whole Bitcoin payment on a pretend network. The Bitcoin page and payment record fit a phone screen. With tracking: a payment on the pretend network finished with nobody touching it, the alert appeared, and a test receiver got the short message. With statements: CSV and OFX imports, a file whose dates are unclear, a credit card, recording, matching, undoing, removing and the alerts, on a computer and a phone screen. With the real test bank: wrong keys refused, accounts added and read, disconnected |

**Not run:** a Bitcoin payment on the real test network, which needs a person with a wallet and free test coins; [BITCOIN.md](BITCOIN.md) has the steps. The GitHub Actions workflow, including Gitleaks and CodeQL. Load testing. Any independent security review. The interface has no automated tests yet, and delivery and invoice screens were not clicked through by hand.

**Found and fixed while adding Bitcoin:**

- A payment could be sent after its recipient's account number was changed, on the old approval. It now stops.
- Linking a wallet did not ask for a fresh second factor. An existing test caught it.
- Node gives up on a server after a quarter of a second, which is too short for distant ones. It made one of the two Bitcoin sources unreachable.
- A replaced payment's fee was taken from one source. All must now agree.

**Found and fixed while connecting a bank:**

- The bank filters by the day of purchase, although its documentation says the day of posting. A purchase posted 24 days late went missing without a sound. SOLVEN now asks much further back and checks the running balance.
- Someone outside an organisation could have got a different refusal than for one that does not exist. The test had passed only because its server had no bank.
- The bank sends some characters in coded form, such as `&apos;`.

**Found and fixed while adding bank statements:**

- An OFX file that was cut off near its end was accepted, which could have hidden missing transactions.
- The same purchase in two file formats was counted twice when the second bank file gave it a later day.
- Lines of zero, a file with a million open tags, and very large files made the reader fail or slow down.
- The first design compared balances even when the first file had none to begin with.
- Two habits of real banks made the MT940 reader refuse good files: spaces instead of a missing date, and the bank's own lines between messages. The sample files showed this.
- Nine new routes were not yet covered by the test that keeps outsiders out. That test noticed. Another one now covers every table, including future ones.

**Found and fixed while adding tracking:**

- About one public Bitcoin wallet in 300 was refused as if it were a private key, and its owner told that it was exposed. Random letters in a public key can spell the start of a private one. This is probably also why one test had failed once without a known cause.
- After every restart, tracking was reported as late for half a minute.

## Known problems and limits

1. Ordinary payments go to a simulator, and Bitcoin payments use test coins. Real-money connections are refused in code: see [PRODUCTION_READINESS.md](PRODUCTION_READINESS.md).
2. No sanctions or fraud screening provider exists. A real payment would be held for that reason alone.
3. Tracking stops when SOLVEN stops. Only an outside check of `/health/ready` can notice that.
4. Currency exchange exists in the core library but cannot be used in a payment.
5. The daily limit counts each account separately and uses UTC days.
6. Rate limits are counted per process.
7. Email addresses are not verified and no email is sent, so invitation tokens are passed on by hand.
8. Guessing on purpose can keep someone's account paused, for up to 15 minutes at a time.
9. Outside SOLVEN, alerts go to one address for the whole server, with no detail. There is no email. The message was tested against a local receiver, not a real phone.
10. Old sessions and security events are never deleted.
11. There is no container image.
12. Bitcoin has limits of its own, listed in [BITCOIN.md](BITCOIN.md), and bank statements in [BANK_STATEMENTS.md](BANK_STATEMENTS.md).
13. No statement from a real bank has been imported yet, only made-up and published sample files, and a test bank's made-up accounts.
14. The connected test bank marks all transactions of its savings accounts as not finished, so those show nothing. More limits are in [BANK_CONNECTIONS.md](BANK_CONNECTIONS.md).

## Waiting on people

| Needed | For |
|---|---|
| Approval of GitHub's `workflow` permission | Adding the automated checks to the repository |
| Branch protection switched on in GitHub settings | Enforcing review; steps are in [DEPLOYMENT.md](DEPLOYMENT.md) |
| Someone with a test wallet and free test coins | The first payment on the real test network |
| A statement downloaded from a real bank | Proving that its files are read correctly |
| An account at a bank that offers an API, and the checks in [PRODUCTION_READINESS.md](PRODUCTION_READINESS.md) | Reading a real bank account |
| Legal advice for the countries involved | Any use for other people's payments |
| An AI provider key | Testing agents against a real model |

## Next

1. Practice payments through the test bank, behind the same limits, approvals and reconciliation as every other payment.
2. A statement from a real bank, with names and amounts changed, to prove the readers on it.
