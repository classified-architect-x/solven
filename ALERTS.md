# Automatic tracking and alerts

While SOLVEN is running, it follows open payments and wallets by itself and tells people when something needs them. Nobody has to press "Check the network".

## What it does

Every 30 seconds it looks for work that is due:

| What | How often |
|---|---|
| An open payment | Every 2 or 3 minutes at first, then every 10 minutes, and every hour after a day |
| A linked Bitcoin wallet | Every 30 minutes, and right after one of its payments finishes |
| A connected bank account | Every 4 hours, or after half an hour if the bank did not answer |
| Things that need a person | Every round |

It **only reads** from banks and networks. The one thing it may change is to record an outcome that the provider confirmed, with its ledger entry. The database refuses it every other step, so it cannot propose, approve, cancel or send a payment. Records it writes are marked "SOLVEN" instead of a person's name.

It waits while SOLVEN is in read-only emergency mode, and leaves suspended organisations alone. A freeze does not stop it, because a freeze stops money from leaving, not finding out what already happened.

## Alerts

| Alert | Level | Goes away |
|---|---|---|
| A payment may or may not have been paid | Urgent | By itself, once that is known |
| A payment went through but the ledger would not record it | Urgent | By itself, once recorded |
| A critical security event | Urgent | When someone with access to the audit trail has seen it |
| A payment failed | Warning | When someone has seen it |
| A sent payment is taking too long | Warning | By itself |
| A payment cannot be checked for more than half an hour | Warning | By itself |
| Reading from a bank has stopped and needs a person | Warning | By itself, once solved |
| A bank has not answered for more than six hours | Warning | By itself |
| Imported bank statements do not add up | Warning | By itself |
| The bank statement should show a ledger entry, but does not | Warning | By itself |
| A payment has waited more than a day for a decision or signature | Note | By itself |
| A wallet and the ledger differ, for example because coins arrived | Note | By itself, once an entry explains it |
| A bank statement has lines that the ledger does not | Note | By itself, once matched or recorded |
| A payment that SOLVEN finished for you | Note | When someone has seen it |

"Mark as seen" counts for the whole organisation and is written in the audit trail. An alert about something that is still so cannot be dismissed, only solved.

## Get a message on your phone

Alerts are normally shown only inside SOLVEN. To hear about warnings and urgent alerts elsewhere, give SOLVEN one address to send a short message to. Any service works that accepts plain text by HTTPS POST. [ntfy](https://ntfy.sh) is free and needs no account:

1. Install the ntfy app on your phone.
2. Make up a long, random topic name, such as the output of `openssl rand -hex 16`, and subscribe to it in the app. **Treat it as a password:** anyone who knows it can read and send messages there.
3. Add it to `.env` and restart SOLVEN:
   ```
   ALERT_URL=https://ntfy.sh/your-long-random-topic
   ```
4. Try it: `npm run operator -- test-alert`

The message says only how many things need attention and how urgent they are, for example "2 things need your attention, 1 of them urgently. Open SOLVEN to see what." It never contains names, amounts or reasons, because it passes through someone else's service.

If messages stop arriving, SOLVEN keeps trying every 5 minutes and says so on the Alerts page.

## When SOLVEN itself stops

Nothing inside a stopped program can warn you. The Alerts page says when tracking last finished and turns red if that is more than 10 minutes ago. For anything that matters, let an outside monitoring service ask `/health/ready` every few minutes. It answers `"tracking": "on"`, or `"late"` when tracking is stuck while the rest still works.

Set `TRACKING=false` to switch it off. Several copies of SOLVEN can run at once; each payment is checked by only one of them at a time.

## Limits

- Messages go to one address for the whole server, not per person or organisation. There is no email yet.
- Passwords being guessed and similar events on someone's own account are shown to every organisation that person belongs to.
- The levels and waiting times above are fixed.
