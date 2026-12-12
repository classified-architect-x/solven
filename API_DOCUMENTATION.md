# API

The running API describes itself in OpenAPI 3.1 at `/openapi.json`. That file is generated from the same schemas that validate requests, so trust it over this page.

## Conventions

- Send and receive JSON. Times are ISO 8601 in UTC. Unknown fields are rejected.
- **Every request that changes something must send `X-Solven-CSRF: 1`.**
- Signing in sets a cookie. There are no API tokens yet.
- Every response carries `X-Request-Id`, which also appears in the audit trail.
- Statement files travel as base64 inside JSON, up to 3 MB. Every other request is limited to 64 KB.
- An organisation you do not belong to looks exactly like one that does not exist (`404`).

Errors always have this shape. Rely on `code`, not on the message:

```json
{ "error": { "code": "PERMISSION_DENIED", "message": "Your role does not allow this.", "requestId": "…" } }
```

| Status | Codes you are likely to meet |
|---|---|
| 400 | `VALIDATION_FAILED` (with `fields`), `BAD_REQUEST` |
| 401 | `UNAUTHENTICATED`, `INVALID_CREDENTIALS`, `MFA_REQUIRED`, `INVALID_MFA_CODE` |
| 403 | `PERMISSION_DENIED`, `MFA_ENROLMENT_REQUIRED`, `MFA_STEP_UP_REQUIRED`, `ROLE_NOT_ALLOWED`, `CSRF_CHECK_FAILED` |
| 404 | `NOT_FOUND`, `INVITATION_NOT_VALID` |
| 409 | `LAST_OWNER`, `ALREADY_FROZEN`, `EMAIL_IN_USE`, `SUSPECTED_DUPLICATES` and similar conflicts |
| 429 | `RATE_LIMITED`, `TOO_MANY_ATTEMPTS` |
| 503 | `READ_ONLY_MODE`, `SERVICE_BUSY`, `SERVICE_UNAVAILABLE`, `BITCOIN_UNAVAILABLE`, `BANK_UNAVAILABLE`, `BANK_ANSWER_UNUSABLE` |

After `SERVICE_BUSY`, the change was not made and you can try again. After `SERVICE_UNAVAILABLE`, the outcome is unknown, so check the current state first.

## Endpoints

| Method and path | Purpose | Permission |
|---|---|---|
| `GET /health/live`, `GET /health/ready` | Is it running; can it serve | none |
| `POST /v1/auth/register` | Create an account, if registration is open | none |
| `POST /v1/auth/sign-in`, `/sign-out` | Start or end a session | none / signed in |
| `GET /v1/auth/me` | Who is signed in | signed in |
| `POST /v1/auth/password` | Change password, ending other sessions | signed in |
| `GET /v1/auth/sessions`, `DELETE …/{id}` | List or end sessions | signed in |
| `POST /v1/auth/mfa/totp`, `…/confirm` | Turn on two-step verification | signed in |
| `DELETE /v1/auth/mfa/totp` | Turn it off | signed in, recent code |
| `POST /v1/auth/mfa/verify` | Finish signing in, or confirm a sensitive action | password accepted |
| `GET`, `POST /v1/organisations` | List or create | signed in |
| `POST /v1/invitations/accept` | Join an organisation | signed in |
| `GET /v1/payment-connections`, `GET /v1/bitcoin/networks` | What SOLVEN is connected to | signed in |
| `GET /v1/banks` | Banks that SOLVEN can read, and the keys each needs | signed in |
| `GET /v1/bitcoin/networks/{network}/status`, `…/transactions/{txid}` | Read a Bitcoin network | signed in |

The rest are under `/v1/organisations/{orgId}`. † needs a code entered in the last 10 minutes.

| Method and path | Purpose | Permission |
|---|---|---|
| `GET /members` | List members | `org:read` |
| `PATCH`, `DELETE /members/{userId}` | Change role, remove | `members:manage` † |
| `POST /invitations`, `DELETE /invitations/{id}` | Invite, revoke | `members:manage` † |
| `GET /controls` | What is frozen | `controls:read` |
| `POST /freezes` | Freeze | `controls:freeze` |
| `POST /freezes/{id}/lift` | Unfreeze | `controls:unfreeze` † |
| `GET`, `POST /credentials` | List without values, store | `credentials:manage` † |
| `PUT /credentials/{id}/secret`, `DELETE /credentials/{id}` | Replace, revoke | `credentials:manage` † |
| `GET /audit`, `GET /audit/verification`, `GET /security-events` | Read, check integrity | `audit:read` |
| `GET /overview` | What needs attention | `org:read` |
| `GET /accounts`, `GET /journal` | Balances and entries | `ledger:read` |
| `POST /accounts`, `POST /accounts/{id}/close` | Open, close | `ledger:accounts:manage` † |
| `POST /journal`, `POST /journal/{id}/reverse` | Post by hand, reverse | `ledger:post` † |
| `GET /statements`, `GET /accounts/{id}/statement` | How accounts compare with their bank statements | `ledger:read` |
| `POST /accounts/{id}/statement/preview` | Read a statement file without keeping anything | `ledger:post` † |
| `POST …/statement/imports`, `DELETE …/imports/{importId}`, `DELETE …/imports` | Import a file, take back the newest, take back all | `ledger:post` † |
| `GET /bank-connections` | Connected banks and how reading goes | `ledger:read` |
| `POST /bank-connections`, `PUT …/{id}/keys`, `DELETE …/{id}` | Connect for reading, replace keys, disconnect | `credentials:manage` † |
| `GET …/{id}/accounts`, `POST …/{id}/feeds`, `DELETE …/feeds/{feedId}` | Accounts at the bank; start and stop reading one | `credentials:manage` † |
| `POST …/feeds/{feedId}/read` | Read now instead of waiting | `ledger:post` † |
| `POST …/statement/matches`, `…/matches/ready`, `DELETE …/matches/{matchId}` | Match lines, make all certain matches, undo | `ledger:post` † |
| `POST …/statement/entries` | Post entries for bank lines the ledger does not know | `ledger:post` † |
| `GET /limits`, `GET /recipients`, `GET /transactions`, `GET /transactions/{id}` | Read | `transactions:read` |
| `PUT /limits` | Set limits for a currency | `policies:manage` † |
| `POST /recipients`, `PUT /recipients/{id}/account`, `PUT /recipients/{id}/status` | Manage recipients | `beneficiaries:manage` † |
| `POST /transactions` | Propose; needs an `Idempotency-Key` header | `transactions:propose` |
| `POST /transactions/{id}/approve`, `/reject`, `/clear-review` | Decide, never on your own | `transactions:approve` † |
| `POST /transactions/{id}/execute` | Carry out | `transactions:execute` † |
| `POST /transactions/{id}/reconcile` | Ask the provider; never resends | `transactions:reconcile` † |
| `POST /transactions/{id}/cancel`, `/reevaluate` | Cancel, check again | `transactions:cancel`, `transactions:propose` |
| `POST /transactions/{id}/bitcoin/unsigned` | Download the payment to sign in your wallet | `transactions:execute` † |
| `POST /transactions/{id}/bitcoin/signed` | Check a signed payment and send it | `transactions:execute` † |
| `POST /transactions/{id}/bitcoin/withdraw` | End a prepared payment that nobody received | `transactions:execute` and `transactions:reconcile` † |
| `GET /bitcoin/wallets`, `POST …/{id}/refresh`, `GET …/{id}/receive` | Balances, read again, next address | `ledger:read` |
| `POST /bitcoin/wallets`, `POST …/{id}/archive` | Link, unlink | `wallets:manage` † |
| `GET /alerts` | What needs attention, and whether tracking runs | `org:read`, then each alert's own |
| `POST /alerts/{id}/dismiss` | Mark as seen; † for urgent ones | `alerts:manage` |
| `GET /supply` | Orders and invoices | `supply:read` |
| `POST /supply/orders`, `…/{id}/deliveries`, `…/{id}/invoices`, `/supply/invoices/{id}/match`, `/cancel` | Run purchasing | `supply:manage` |
| `POST /supply/orders/{id}/decision` | Approve or cancel an order | `supply:approve` † |
| `POST /supply/invoices/{id}/pay` | Propose paying a matched invoice | `transactions:propose` |
