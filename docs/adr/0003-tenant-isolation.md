# 0003. The database separates organisations

**Status:** accepted, 2026-12-12

## Decision

Every table with tenant or personal data uses PostgreSQL row-level security. The API connects as `solven_app`, which does not own the tables and cannot bypass it. Each request sets its user and organisation for one transaction only.

## Why

A single forgotten `WHERE org_id = …` would otherwise show one organisation another's data. With this in place, that mistake returns nothing.

## Consequences

- The API checks at start-up that its role is restricted, and refuses to run otherwise.
- We do not use `FORCE ROW LEVEL SECURITY`. The owner role needs to see every row for operator commands and complete backups. That role must therefore never be given to the API.
- Sign-in has to look people up before knowing who they are. That code alone sets `app.auth_scope`.
- Every new tenant table needs a policy, and a test fails if one is missing.
