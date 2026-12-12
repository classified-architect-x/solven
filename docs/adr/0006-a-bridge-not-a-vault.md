# 0006. SOLVEN is a bridge, not a vault

**Status:** accepted, 2026-12-12

## Decision

SOLVEN never holds anyone's money. It connects to accounts and wallets that people already have, and sends instructions those accounts carry out. Money goes directly from the sender's account to the recipient's.

- **Banks and payment companies:** SOLVEN instructs the owner's own account through the provider's API. It has no pooled account of its own.
- **Bitcoin and other crypto:** SOLVEN prepares an unsigned transaction. The owner signs it in their own wallet or hardware device. SOLVEN never asks for, stores or sees a private key or seed phrase.
- **Stocks and loans:** orders and applications go through the owner's own broker or lender.
- The ledger is a record of what happened. It is not a balance held for someone.

## Why

Holding money makes SOLVEN a target and makes every mistake worse. A bridge has nothing to steal, and people keep control of their own funds.

## Consequences

- Every connection implements `PaymentProvider` in `apps/api/src/payments/provider.ts`. There is no "universal" connection: each system has its own rules for identity, limits and confirming a payment, so each needs its own tested adapter.
- Currencies such as the rand or the dollar exist only as bank balances. Moving them always needs a bank or payment company at the other end.
- Not holding money does not settle the legal question. In many countries, starting payments or crypto transfers for other people is regulated even when nothing is held. Whoever runs SOLVEN for others must find out what applies to them.
