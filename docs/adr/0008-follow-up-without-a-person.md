# 0008. SOLVEN may finish a payment without a person

**Status:** accepted, 2026-12-12

## Decision

A worker inside the API follows open payments on its own. When the provider or network confirms an outcome, it records that outcome and the ledger entry. It does nothing else.

- **Same rules, whoever asks.** The worker and the "Check" button share one piece of code and need the same evidence.
- **The limit is in the database.** A step without a person as its author is accepted only if it records success or failure. A journal entry without one is accepted only for a payment. A mistake in the worker cannot approve or send anything.
- **Work is claimed in the database,** for five minutes at a time. Copies never collide, and one that stops leaves nothing stuck.
- **The worker cannot see across organisations.** The database hands it identifiers of work that is due, and it then opens each organisation separately, as any request does.
- **Alerts are facts with a cause.** The database compares what is true now with what is open. Lasting ones close by themselves, so nobody can wave away a problem that is still there.
- **Messages outside SOLVEN carry no content,** only a count and how urgent it is.

## Rejected

- **A separate queue or scheduler service.** PostgreSQL already does what is needed here; see [0001](0001-modular-monolith.md).
- **Resending a payment that has no answer.** Never. An unknown outcome is asked about, not repeated.
- **A fake "system" user.** Every list of people would need to hide it, and it could be given a role by mistake.

## Consequences

- Recording an outcome no longer needs a recent second factor, because no person decides anything: the provider does.
- Tracking stops when SOLVEN stops, so an outside check of `/health/ready` is needed for anything important.
- Connected wallets are read every 30 minutes, so the first Bitcoin source sees those questions even when nobody is using SOLVEN.
