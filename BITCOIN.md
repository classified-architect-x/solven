# Bitcoin

SOLVEN prepares a payment. You sign it in your own wallet. SOLVEN then watches the network and records the payment once it is final. It never sees a private key or backup words, so it cannot spend anything.

| | Test network (signet) | Real Bitcoin |
|---|---|---|
| Currency in SOLVEN | `TBTC`, worth nothing | `BTC` |
| Read balances, addresses, transactions and fees | Yes | Yes |
| Prepare and send payments | Yes | **No.** Refused in the code and again by the database |

Real payments stay off until every line in [PRODUCTION_READINESS.md](PRODUCTION_READINESS.md) is true for Bitcoin.

## Connect a network

Set these in `.env`. A development setup made by `npm run db:start` has them already.

```
BITCOIN_SIGNET_SOURCES=https://blockstream.info/signet/api,https://mempool.space/signet/api
BITCOIN_MAINNET_SOURCES=https://blockstream.info/api,https://mempool.space/api
```

Each address is a server with the [Esplora API](https://github.com/Blockstream/esplora/blob/master/API.md).

- **Use two different ones.** A payment becomes final only when all of them name the same block. With one source, you are trusting it alone.
- **Put the fastest, or your own, first.** It is the one asked for wallet balances, which takes 40 or more questions. Some public services slow this down a lot.
- **Privacy:** the first source can see which addresses belong together. Running your own server is the only way around that.
- Leave them empty to make no outside connection at all.

## Try it with test coins

1. Install [Sparrow Wallet](https://sparrowwallet.com/download/), or another wallet that supports signet and PSBT files. In Sparrow, use the Tools menu to restart it in Signet.
2. Make a new wallet with the script type **Native Segwit (P2WPKH)**. Write its backup words on paper. Never type them into SOLVEN or any website.
3. In the wallet's settings, copy the **descriptor**. It looks like `wpkh([a1b2c3d4/84h/1h/0h]tpub…/<0;1>/*)#checksum`. It shows your addresses but cannot spend.
4. In SOLVEN, open **Bitcoin**, then **Link a wallet**, and paste it. Check that the address SOLVEN shows is the first one in your wallet.
5. Press **Read balance**, then **Receive**. Ask a signet faucet, such as `alt.signetfaucet.com`, to send free test coins to that address.
6. Wait for a block, about ten minutes, and read the balance again. Post a ledger entry for the coins that arrived: debit the wallet's account, credit an equity or income account.
7. Set payment limits for `TBTC`, add a recipient with a signet address, and propose a payment. Someone else approves it.
8. Press **Prepare for signing** and download the file. Open it in your wallet, compare the address and amount, and sign.
9. Send it from your wallet, or bring the signed file back to SOLVEN.
10. Press **Check the network** after two blocks. The payment and its fee are now in the ledger.

Payments below 546 satoshis (0.00000546) are refused, because the network does not carry them.

## What SOLVEN checks

**Before preparing:** every normal payment rule, with the highest fee you allow counted on top of the amount. The address, including its checksum and network. That it is not your own wallet.

**While preparing:** each coin's full original transaction, so a data source cannot lie about what it is worth. Only confirmed coins are used, and never one that another unfinished payment uses. The fee is the lowest that any source suggests, at least 1 satoshi per virtual byte, and never above your limit. The result is read back and compared with what was approved.

**Before sending a signed payment:** that it is exactly the one prepared, that every signature is right and covers the whole payment, and that the approval, limits, freezes and recipient details still hold.

**Afterwards:** it is recorded only after enough confirmations (two on signet, six on real Bitcoin) when all sources agree.

## If something goes wrong

| What happened | What SOLVEN does |
|---|---|
| A source does not answer | Nothing changes. A payment being prepared stays approved |
| You change your mind before downloading | **Withdraw** ends it for good, because nobody can have signed it |
| You change your mind after downloading | It cannot be withdrawn, since a signed copy might exist. Send the same coins to yourself in your wallet; once that is final, SOLVEN marks the payment failed and frees the money |
| You raised the fee in your wallet | Recognised as the same payment, with the fee you really paid |
| Your wallet paid in another way | Marked failed, with a warning not to pay again and the transaction to look at |
| Nobody has seen the payment | It stays open, however long that takes. It is never called failed just for being absent |

## Limits

- Single-signature native SegWit wallets only (BIP 84). No multi-signature, Taproot or older wallet types yet.
- Signet, testnet and other test networks share one address format, so SOLVEN cannot tell those apart. It always tells them from real Bitcoin.
- Once you have the file, you can sign and send it from your wallet even if SOLVEN is frozen. A freeze stops SOLVEN, not your wallet.
- A payment already recorded as final is not reopened if the network later discards that many blocks. That is rare, but possible.
- Nothing checks in the background. Someone has to press **Check the network**.
- Wallets with more than 1,000 used addresses, or addresses holding more than about 500 coins on a public source, cannot be read.
- Coins that arrive are shown as a difference between wallet and ledger. A person records what they were for.
