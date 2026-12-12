# 0004. Roles and permissions live in code

**Status:** accepted. Recorded on 2026-12-12 for code that already existed.

## Decision

What each role may do is defined in `packages/core/src/permissions.ts`. The database stores only which role a member has. There are no `roles` or `permissions` tables.

## Why

A permission change is a security change. In code it gets reviewed, tested and versioned; in a table, one `UPDATE` could quietly grant everything. AI agents also have a fixed list of permissions they can never hold, whatever an administrator configures.

## Consequences

- Custom roles are not possible yet. If they become necessary, they should only ever narrow a built-in role.
- The database repeats the list of role names in a constraint, and a test keeps the two in step.
