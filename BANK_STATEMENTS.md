# Bank statements

You download a statement from your bank, and SOLVEN compares it with your ledger. It finds payments that never left, money you forgot to record, and lines that were counted twice. This needs no connection to the bank and nobody's permission.

Importing a statement **moves no money and changes nothing in the ledger**. The ledger changes only when you choose "Record" for a line.

## Import one

1. In your bank's website, download the statement as **CSV, OFX, camt.053 or MT940**. If you can choose, prefer camt.053 or MT940, then CSV with a balance column. A PDF or an Excel workbook does not work.
2. In SOLVEN, open **Bank statements** and choose **Import a statement**.
3. Check what SOLVEN read: the period, money in and out, and the first lines. Nothing is kept until you press **Import**.

Start with the oldest statement you want, then go forward. Periods may overlap: lines you already have are recognised and left out.

You need a ledger account for the bank first, of the type "asset". For a credit card, use "liability".

### CSV files

Every bank lays these out differently. SOLVEN guesses, shows you the result, and remembers it for that account. If it guessed wrongly, open **How this file is laid out** and choose the columns.

It asks instead of guessing when a file can be read in two ways, such as `03/04/2026` (3 April or 4 March) or `1,234` (one thousand or one point two).

If there is a balance column, SOLVEN checks that every balance follows from the one before. That proves that no row is missing and every amount was read correctly.

## Read the result

| | Meaning | What to do |
|---|---|---|
| **On the statement, not in the ledger** | Money moved and SOLVEN does not know why | Match it with an entry, or choose **Record** and say what it was for |
| **In the ledger, not on the statement** | You recorded something the bank does not show | "Not expected yet" is normal for a few days. "Should be there" needs checking: the money may never have moved |
| **Missing from the imported statements** | The bank's balance and the imported lines differ | Look for a period you did not import |

The box at the top shows the whole sum, from the bank's balance to the ledger's, so you can check it yourself.

## How lines are matched

SOLVEN matches by itself only what leaves no doubt:

- an equal amount, to the cent, in the same direction, at most 7 days apart, and neither side has a second partner that would fit as well;
- or an equal amount, at most 30 days apart, where the bank's text contains the payment's reference;
- an entry and its reversal, which cancel each other;
- the balance before your first statement, with what the ledger had recorded before that day.

Everything else waits for you. You can tick several lines on either side, for example one transfer that paid three invoices. Both sides must be equal, and the database checks that too. Every match can be undone.

### When the first balance does not fit

The line "Balance before the first statement" says what was already in the account. If your ledger started with another amount, post an entry for the difference in **Accounts and ledger**, dated before the statement begins. Then tick the line and the entries that explain it, and match them.

## What SOLVEN refuses

- A file whose own balances do not add up, that is cut off, or that contradicts itself
- A statement in another currency, or of another bank account than before
- A file with a date in the future, which usually means that day and month were swapped
- Recording a line that may be a payment SOLVEN has not finished yet, because it would be counted twice. You can say that it is something else

## Alerts

If something is still open an hour after the last import, the **Alerts** page says so. Statements that do not add up, and entries the bank never showed, are warnings. Lines missing from the ledger are a note. All three go away by themselves once solved.

## Take an import back

Choose **Remove** next to the newest file. Its lines and matches go. Ledger entries you posted from it stay, because nothing in the ledger is ever removed. Earlier files can be removed once the newer ones are gone.

## What is kept

The lines, the period, the balances and the file's fingerprint (SHA-256). Not the file itself. The bank account number is encrypted, and only its last four characters are shown. The text of each line is stored as the bank wrote it and can name people. See [PRIVACY.md](PRIVACY.md).

## Limits

- **Tested with made-up files and published samples,** not yet with a file from a real bank. Please report a file that is read wrongly, with the names and amounts changed.
- MT940 files that leave spaces for a missing date, or have lines of their own between messages, are refused for now. Choose another format if your bank offers one.
- At most 3 MB and 20,000 lines in one file. Ordinary currencies only, not Bitcoin.
- An account cannot go below zero in the ledger, so an overdrawn bank account cannot be recorded in full yet.
- OFX files name only a closing balance, and some files none. SOLVEN then says that it cannot prove the file is complete.
- If the first file had no balance, totals cannot be compared for that account. Remove the imports and begin with a file that has one.
- Statements can only be added after the first one, not before it. To go further back, remove them and begin with the oldest.
- Month names are understood in English only. QIF files are not supported, because they do not say which way round their dates are.
- The waiting times above are fixed.
