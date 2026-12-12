# Changelog

Notable changes, newest first. There has been no release yet.

## Unreleased

### Added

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
