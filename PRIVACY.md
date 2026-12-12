# Privacy

SOLVEN is software you run yourself. The project receives no data from your installation. SOLVEN contacts outside services only if you connect Bitcoin or a bank, or set an address for alerts, and then only the ones you choose.

## What an installation stores

| Data | Why | Kept |
|---|---|---|
| Email, display name | To identify people | Until removed by the operator |
| Password hash, encrypted authenticator secret, recovery code hashes | To sign in | Until changed or turned off |
| IP address and browser name for each session | So people can recognise their sessions | Not deleted automatically |
| Recipients: name, country and encrypted account number | To pay them | Until removed by the operator |
| Public descriptors of Bitcoin wallets, encrypted | To show balances and prepare payments. They reveal every address of the wallet | Until removed by the operator |
| Bank statement lines: day, amount and the bank's text, which can name people | To compare with the ledger | Until the import is removed |
| Keys of connected banks, encrypted | To read accounts. They can show everything the bank allows them to | Until disconnected |
| Names that a bank gives to connected accounts, with the last four digits | To tell them apart | Until removed by the operator |
| Bank account numbers from statements, encrypted | To recognise a statement of another account | Until the account's last import is removed |
| Audit events, including the email of people invited | Accountability | Permanently, by design |
| Security events with IP address | To detect abuse | Not deleted automatically |

Statement files are read and not kept. Their names are shown without account numbers.

Request logs contain IP addresses and web addresses, but never passwords, codes, cookies or keys. Tests check this.

## What Bitcoin sources learn

The first server you name is asked about each of your wallet's addresses, so it can tell that they belong together and see your server's IP address. All of them learn which transactions you follow. Linked wallets are read every 30 minutes while tracking is on. SOLVEN sends no names, descriptors or account details. To avoid this, use your own server. See [BITCOIN.md](BITCOIN.md).

## What a connected bank learns

Your server's address, which keys are used, and that it is asked every 4 hours. Nothing from SOLVEN is sent to it. See [BANK_CONNECTIONS.md](BANK_CONNECTIONS.md).

## What an alert address learns

That your SOLVEN needs attention, how many things, how urgently and when. No names, amounts or reasons.

## Known gaps

- There is no tool yet to export or erase one person's data, or to delete old sessions and security events.
- Audit events cannot be edited, so whoever runs SOLVEN must weigh erasure requests against record-keeping duties.

Whoever runs an installation is responsible for meeting the privacy law that applies to them.
