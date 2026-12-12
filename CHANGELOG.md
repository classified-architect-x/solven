# Changelog

Notable changes, newest first. There has been no release yet.

## Unreleased

### Added

- Bitcoin: watch-only wallets, network status, and payments with test coins that the owner signs in their own wallet
- Network fees in payments, limits and the ledger
- Several payment connections at once, chosen by the account that pays
- Stored double-entry ledger, protected by database rules
- Payments and transfers with limits, risk checks, separate approvers and reconciliation, through a simulator
- Purchase orders, deliveries and invoice matching
- Web interface

- Financial core: money, currencies, exchange rates, fees, ledger rules, transaction states, risk rules, permissions and the transfer policy engine
- API with accounts, sessions and two-step verification
- Organisations, roles and invitations, kept apart by PostgreSQL row-level security
- Hash-chained audit trail and separate security events
- Emergency freezes, read-only mode and incident mode, with an operator command line
- Encrypted storage for provider credentials, with key rotation
- Local development database, backup drill, continuous integration and documentation

### Fixed

- A payment could still be sent after its recipient's account number had been changed, on the strength of the earlier approval. Such payments now stop and must be proposed again.

### Changed

- `GET /v1/payment-connection` became `GET /v1/payment-connections` and returns a list
- A payment through a real-money connection is refused when it is proposed, not only when it is sent
