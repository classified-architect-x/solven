# 0009. Bank statements are evidence, not entries

**Status:** accepted, 2026-12-12

## Decision

An imported statement is stored beside the ledger and compared with it. It never posts anything by itself.

- **Two records, kept apart.** The ledger says what we believe happened. The statement says what the bank says happened. Comparing them is only worth something if neither is copied from the other.
- **The bank's own sums are the judge.** Where a file has balances, every line must fit them, or the file is refused. Over several files, the last balance must equal everything imported so far.
- **Ask, do not guess.** A date, an amount or a repeated line that can be read in two ways is put to a person.
- **Match alone only what has one possible partner.** A wrong match hides a real problem, while an open line only asks a question.
- **Equal to the cent, in the database.** Both sides of a match must add up to the same and belong to one account. The application cannot save anything else.
- **Never record a payment that is still open.** Its outcome belongs to the provider; see [0008](0008-follow-up-without-a-person.md). A bank line may hint at the answer but does not give it.
- **We wrote the file readers ourselves.** They are small, know none of XML's dangerous features, and refuse what they do not understand. A general library would bring features that no statement needs.

## Rejected

- **Posting every bank line as an entry.** It would make the two always agree and find nothing.
- **Letting AI choose matches or categories.** It may suggest one later. Fixed rules and people decide.
- **Trusting the bank's transaction numbers alone.** They should be unique, but some banks repeat them or start again in each file, and a real transaction would vanish silently.
- **Keeping the original file.** It holds more personal data than is needed. Its fingerprint shows whether a file is the same one.

## Consequences

- Entries now carry the day something happened as well as the day it was written down.
- Imports form a chain, so only the newest can be taken back.
- A bank connection can later deliver the same lines through the same checks.
