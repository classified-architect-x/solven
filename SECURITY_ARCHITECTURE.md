# Security architecture

This describes what the code does today. Anything planned is marked as such.

## Trust boundaries

| Boundary                      | Rule                                                                                                                 |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Browser → API                 | Everything received is untrusted. Schemas reject unknown fields.                                                     |
| API → database                | The API's role cannot change the schema, bypass row-level security, alter platform switches or edit the audit trail. |
| Operator → database           | A separate owner role, used only for migrations and operator commands.                                               |
| AI model → anything (planned) | Model output is untrusted data. It can become a proposal, never an authorisation.                                    |

## Signing in

- Passwords are hashed with Argon2id (19 MiB, 2 passes), using Node's built-in OpenSSL binding. Settings are stored with each hash so they can be raised later.
- An attempt is counted before it is checked. After 5 failures the account pauses for 30 seconds, doubling up to 15 minutes. With two-step verification on, the password alone does not reset the count.
- An unknown email and a wrong password give the same answer and do the same hashing work.
- Two-step verification uses TOTP. Each code works once. Ten single-use recovery codes are stored as hashes.
- Session tokens are 256 random bits. Only a SHA-256 hash is stored. Sessions end after 30 minutes idle or 12 hours, and the token is replaced whenever a second factor is entered.
- Cookies are `HttpOnly` and `SameSite=Strict`, plus `Secure` and `__Host-` over https.

## Deciding who may do what

- Access is denied unless granted. A route that does not declare who may call it stops the application from starting.
- All organisation data is reached through one function, `inOrganisation`, which checks membership and permission in the database on every request.
- Roles and permissions are defined in reviewed code: `packages/core/src/permissions.ts`.
- Managing members, credentials, recipients, limits, accounts or the organisation, approving or sending payments, and lifting a freeze all need a second factor entered in the last 10 minutes.
- Nobody can grant a role carrying a permission they lack. Only owners can manage owners and admins. An organisation always keeps at least one owner, enforced by the database.

## Keeping organisations apart

PostgreSQL row-level security applies to every table holding tenant or personal data, independently of the application's own checks. Scope is set per transaction, so a pooled connection cannot carry it over. With no scope set, no tenant rows are visible. See [ADR 0003](docs/adr/0003-tenant-isolation.md).

## Stored secrets

Provider credentials and authenticator secrets use envelope encryption: AES-256-GCM with a random key per secret, wrapped by a key from a keyring file outside the database. Each ciphertext is bound to its record and organisation. No API returns a stored secret, and revoking one erases it.

## Emergency controls

| Control                                            | Who                             | Works without the API |
| -------------------------------------------------- | ------------------------------- | --------------------- |
| Platform-wide execution freeze                     | Operator command                | Yes                   |
| Read-only mode                                     | Operator command                | Yes                   |
| Incident mode (both, and everyone signed out)      | Operator command                | Yes                   |
| Freeze an organisation, provider, account or agent | Any role with `controls:freeze` | No                    |

Freezing needs no second factor; unfreezing does. If the control state cannot be read, changes are refused. Freezes are checked when a payment is proposed and again just before it is carried out.

## Moving money

- SOLVEN never holds money or private keys. See [ADR 0006](docs/adr/0006-a-bridge-not-a-vault.md).
- The only payment connection is a simulator. Real-money connections are refused in code. See [PRODUCTION_READINESS.md](PRODUCTION_READINESS.md).
- The database itself refuses unbalanced entries, overdrafts, edits to posted entries, self-approval and skipped states, even if the application is wrong.
- Changed bank details force a review by a second person for 72 hours.

## Records

- Audit events are append-only and hash-chained, and are written in the same transaction as the change they describe.
- Security events (failed sign-ins, refused access and so on) are written separately, so they survive when a request is rolled back.

## Cryptography in use

| Purpose                | Algorithm                    | At risk from a large quantum computer?  |
| ---------------------- | ---------------------------- | --------------------------------------- |
| Stored secrets         | AES-256-GCM                  | Not in a way that calls for replacement |
| Passwords              | Argon2id                     | No                                      |
| Token and audit hashes | SHA-256                      | Not in a way that calls for replacement |
| One-time codes         | HMAC-SHA-1 (TOTP)            | No                                      |
| Browser connections    | TLS, from your reverse proxy | Yes: depends on its key exchange        |

Stored envelopes name their algorithm and key, so a new algorithm can be added and data migrated gradually. SOLVEN uses no public-key cryptography of its own yet. When it needs some, for example to sign approvals, the candidates are ML-KEM (FIPS 203), ML-DSA (FIPS 204) and SLH-DSA (FIPS 205), all available in Node's OpenSSL. SOLVEN is not "quantum-proof", and cannot change the cryptography of Bitcoin or any other external network.

## Known gaps

- No independent review or penetration test.
- Rate limits are counted in memory, so each API process counts separately.
- Email addresses are not verified and no email is sent. Account recovery is by recovery code or operator.
- Passwords are checked against a short list of common patterns, not a breach database.
- Nothing yet alerts anyone about security events; they can only be queried.
- The keyring is a file. A managed key service is not supported yet.
