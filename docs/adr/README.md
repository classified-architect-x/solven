# Architecture decisions

Short records of decisions that are costly to reverse. Add a new one rather than rewriting an old one; mark the old one as superseded.

| #                                     | Decision                              | Status   |
| ------------------------------------- | ------------------------------------- | -------- |
| [0001](0001-modular-monolith.md)      | One application with PostgreSQL only  | Accepted |
| [0002](0002-integer-money.md)         | Money is whole numbers of minor units | Accepted |
| [0003](0003-tenant-isolation.md)      | The database separates organisations  | Accepted |
| [0004](0004-code-defined-rbac.md)     | Roles and permissions live in code    | Accepted |
| [0005](0005-passwords-and-secrets.md) | Use Node's built-in cryptography | Accepted |
| [0006](0006-a-bridge-not-a-vault.md) | SOLVEN is a bridge, not a vault | Accepted |
| [0007](0007-bitcoin-signed-elsewhere.md) | Bitcoin payments are signed in the owner's wallet | Accepted |
| [0008](0008-follow-up-without-a-person.md) | SOLVEN may finish a payment without a person | Accepted |
| [0009](0009-statements-are-evidence.md) | Bank statements are evidence, not entries | Accepted |
| [0010](0010-read-banks-with-test-money.md) | Banks are read first, with test money | Accepted |
