# 0001. One application with PostgreSQL only

**Status:** accepted, 2026-12-12

## Decision

SOLVEN is one Node.js application with clear internal modules, and PostgreSQL is its only required service. There is no Redis and no separate message broker.

## Why

Financial changes and their audit records must succeed or fail together, which one database transaction guarantees. Every extra service adds a way to be half-finished, and makes self-hosting harder. PostgreSQL can also provide a durable job queue when one is needed, using an outbox table and `FOR UPDATE SKIP LOCKED`.

## Consequences

- Rate limits are counted in each process. Running several API processes multiplies the limit, and this is the most likely first reason to add Redis.
- Revisit when measurements show a need, not before. Candidates are shared rate limits, event volume PostgreSQL cannot carry, or a module that has to scale separately.
