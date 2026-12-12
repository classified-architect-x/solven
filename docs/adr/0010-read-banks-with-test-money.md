# 0010. Banks are read first, with test money

**Status:** accepted, 2026-12-12

## Decision

SOLVEN connects to a bank's test service, for reading only. What it reads takes the same path as an imported statement file.

- **No way to pay exists.** The interface for a bank has no such operation, so no mistake elsewhere can use one. Paying will be a separate interface behind the policy engine, not an addition to this one.
- **Test money has its own currency.** A test bank's rand is kept as `TZAR`, as test bitcoin is kept as `TBTC`. Entries must balance in each currency, so made-up money cannot reach a real account. The database accepts nothing else for a connected account.
- **Real banks need a migration.** The database allows only the mode `sandbox`, and the code holds only the address of the test service. Turning that around is a change that people will see and review.
- **The bank's own running balance is the proof.** It shows whether a transaction is missing. A single jump is kept and reported; many mean that the answer was misunderstood, and nothing is kept.
- **History must not change.** Booked transactions never vanish. If some do, SOLVEN stops and asks.
- **Questions are asked outside database transactions,** so a slow bank cannot hold locks.

## Rejected

- **A general "any API" connector set up by text.** Every bank has habits that only show in practice. The first one filters by another date than its documentation says, which would have hidden transactions without a sound.
- **Keeping test money in ZAR with a label.** A label can be overlooked. A currency cannot.
- **Believing the documentation alone.** Each bank is also tried against its own test service, and the imitation used in tests copies what was seen there.
- **Storing the sign-in token.** It is kept in memory for its half hour and is never written down.

## Consequences

- Test data has to be recorded against test accounts, which makes trying it out a little longer.
- Adding a bank means writing code for it. That code is small, because checks, matching and alerts are shared.
