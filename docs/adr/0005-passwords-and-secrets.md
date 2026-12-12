# 0005. Use Node's built-in cryptography

**Status:** accepted, 2026-12-12

## Decision

Passwords use Argon2id, and stored secrets use AES-256-GCM, both from `node:crypto`. No third-party cryptography package is installed. This needs Node 24.7 or newer.

## Why

It uses OpenSSL, which is widely reviewed, and avoids native add-ons that run code at install time.

## Consequences

- `crypto.argon2` is newer than the rest of Node's API, and Node may still adjust it. All use is in `apps/api/src/security/passwords.ts`, and hashes use the standard PHC format, so another library could take over without resetting passwords.
- A test compares our output with `argon2-cffi`, a separate implementation.
