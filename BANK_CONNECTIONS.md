# Bank connections

SOLVEN can read an account directly from a bank, instead of from files you download. It compares what it reads with your ledger in the same way; see [BANK_STATEMENTS.md](BANK_STATEMENTS.md).

> **Only a test bank for now.** Its customers and money are made up. Connecting a real bank account is refused, in the code and by the database, until every line in [PRODUCTION_READINESS.md](PRODUCTION_READINESS.md) is true for it.

| Bank | What works |
|---|---|
| Investec test bank (South Africa) | Reading accounts, booked transactions and balances |

SOLVEN is not connected to or approved by Investec. It uses the bank's public documentation and test service.

## It can only read

- The code that talks to a bank can ask questions and nothing else. It contains no request that could pay, and no address of a real bank.
- What it reads goes into your bank statements. Nothing is posted to the ledger until you choose to.
- If the bank says that your keys could also make payments, SOLVEN tells you. Keys that can only read are safer.

## Connect the test bank

You need to be an owner or admin, with two-step verification on.

1. Open **Connections** and choose **Connect a bank**.
2. Follow **Where to find the keys**. Investec shows test keys to everyone on that page, under "Sandbox credentials". By using them you accept its [terms for developers](https://developer.investec.com/terms-of-use).
3. Paste the three keys and choose **Try the keys and connect**. Keys that do not work are not kept.
4. Choose **Add an account**, pick one of the made-up accounts, and let SOLVEN open a new ledger account for it.

The test money is kept in its own currency, **TZAR**, so it can never mix with real rand. The ledger and the database both refuse it.

## What happens then

SOLVEN reads the account every 4 hours while it is running. Choose **Read now** to do it at once.

- **It asks again for the last two weeks each time,** and leaves out what it already has, so that late postings are not missed.
- **It checks the bank's running balance from line to line.** If a transaction is missing from the answer, the page shows how much.
- **It waits for what is not finished.** Pending transactions, and purchases that the bank has dated in the future, are taken when they are booked.
- **It stops when a person is needed:** when the keys are refused, the answer makes no sense, or the bank no longer shows transactions that it showed before. An alert says why.
- **It keeps trying when the bank does not answer,** every half hour, and alerts you after six hours.

Test banks make up new data from time to time. SOLVEN then stops, because the old transactions are gone. Choose **Remove all** under "Imports" of that account, then **Read now**.

## Stop

**Stop** ends the reading of one account. **Disconnect** erases the keys. What was read stays until you remove it.

## What the bank and SOLVEN learn

The bank sees your server's address, your keys, and when SOLVEN asks. SOLVEN keeps the transactions, the balances, the name the bank gives the account, and its number in encrypted form. The keys are encrypted too, and never shown again. See [PRIVACY.md](PRIVACY.md).

## Limits

- One bank, its test service, and rand only.
- Savings accounts of the test bank show nothing, because the bank marks all their transactions as not finished.
- The bank's documentation says that it filters by the day of posting. Its test service filters by the day of purchase. SOLVEN asks 120 days further back for that reason, and 400 if the balance does not fit. A purchase posted even later shows up as a missing amount.
- Answers in several pages are refused, not read in part. The test service has never sent one.
- An account that is read from a bank takes no statement files, and the other way round.

## Add a bank

Implement `Bank` in `apps/api/src/banks/bank.ts`, as `investec.ts` does, and add it to the list in `http/app.ts`. The interface has no way to pay. Everything after the `Statement` it returns works unchanged. Test it against an imitation that copies the real service's habits, as `test/support/bank.ts` does, and then against the bank's own test service.
