# 0007. Bitcoin payments are signed in the owner's wallet

**Status:** accepted, 2026-12-12

## Decision

SOLVEN links a wallet by its public descriptor, builds payments as PSBT files (BIP 174), and lets the owner's wallet sign them. It reads the network from several independent Esplora servers.

- **Final means all sources agree.** One that is silent, behind or different leaves the payment open.
- **Absent never means failed.** Once a PSBT has been given out it may be signed at any time. The payment fails only when its coins were spent by another transaction that is itself final, or when it was withdrawn before anyone received it.
- **The transaction id is known before signing.** Native SegWit keeps signatures out of it. So the payment can be followed whoever sends it, and a signed copy can be proven to be the approved one.
- **Every coin brings its full original transaction,** so neither SOLVEN nor the wallet relies on a source for its value.
- **Test coins are a separate currency, `TBTC`.** The database refuses to mix the two or to store a payment from a real wallet.
- **The fee has a limit that approvers see.** It counts towards every payment rule. The lowest estimate is used: too low means waiting, too high means money lost. While this was built, one public service suggested 1,999 satoshis per byte for a test network where 1 was enough.

We use `@scure/btc-signer`, `@scure/bip32` and `@noble/curves` for keys, scripts and signatures. They are small and share one author. Outside firms audited early versions (the signer in 2023); later versions were checked only by their author. We do not use the signer's own coin selection, which was never audited. We stay a release or two behind the newest rather than adopting one days after it appears.

## Rejected

- **Holding keys in SOLVEN.** It would make SOLVEN a target; see [0006](0006-a-bridge-not-a-vault.md).
- **Our own Bitcoin node as a requirement.** Best for privacy and trust, but too heavy for a small business to start with. Esplora servers can be pointed at your own node later without code changes.
- **A cancel button after the file was given out.** It could not be true.

## Consequences

- A person must sign each payment, so Bitcoin payments cannot be automated. That is intended.
- The first source learns which addresses belong to a wallet.
- Turning on real payments needs new code, a new database migration and every line of PRODUCTION_READINESS.md.
