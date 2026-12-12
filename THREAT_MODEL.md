# Threat model

Reviewed with every change to authentication, permissions, cryptography, money movement or integrations. It covers the code as it stands. Protections marked **planned** do not exist yet.

**What we protect:** people's accounts, provider credentials, organisation data, the audit trail, emergency controls and, later, financial records and the authority to move money.

**What we assume:** the host and its operator are trusted, TLS ends at a proxy you control, and PostgreSQL and Node.js work as documented.

## 1. Malicious users

- **Attack surface:** Public sign-up, every API route
- **Security boundary:** Browser → API
- **Potential impact:** Abuse of features, spam accounts
- **Prevention:** Registration closed by default; strict schemas; rate limits; no access without membership
- **Detection:** Security events for refused access
- **Recovery:** Disable the account with the operator command
- **Residual risk:** Accounts are free to create where registration is open

## 2. Compromised accounts

- **Attack surface:** Sign-in, stolen session cookie
- **Security boundary:** Browser → API
- **Potential impact:** Actions taken in someone's name
- **Prevention:** Second factor for sensitive actions, re-entered every 10 minutes; `HttpOnly`, `SameSite=Strict` cookies; idle and absolute expiry
- **Detection:** Sign-in failures, pauses and recovery code use are recorded
- **Recovery:** Change password (ends all sessions), or disable the account
- **Residual risk:** Malware on the person's own device can act during a live session

## 3. Credential theft

- **Attack surface:** Passwords, provider keys, the keyring
- **Security boundary:** API → database; database → keyring
- **Potential impact:** Use of someone's provider account
- **Prevention:** Argon2id; envelope encryption; secrets never returned or logged; tests search logs for leaks
- **Detection:** Audit events for every credential change
- **Recovery:** Revoke and replace the credential; re-wrap with a new key
- **Residual risk:** Anyone with both the database and the keyring file can decrypt

## 4. API abuse

- **Attack surface:** All endpoints
- **Security boundary:** Browser → API
- **Potential impact:** Degraded service, data scraping
- **Prevention:** Per-address rate limits; 64 KB body limit; query timeouts; page limits
- **Detection:** Request logs
- **Recovery:** Block the address at the proxy
- **Residual risk:** Limits are per process and per address, so a distributed attacker gets more

## 5. Account takeover

- **Attack surface:** Password guessing, code guessing, recovery
- **Security boundary:** Browser → API
- **Potential impact:** Full control of an account
- **Prevention:** Attempts counted before checking and capped at 5; codes work once; no recovery by email
- **Detection:** `auth.account_paused`, which also alerts the owners and admins of the person's organisations; `auth.mfa_failed`
- **Recovery:** Operator disables the account; person uses a recovery code
- **Residual risk:** An attacker can keep an account paused by guessing on purpose

## 6. Insider threats

- **Attack surface:** Owners, admins, operators
- **Security boundary:** Organisation roles; operator → database
- **Potential impact:** Misuse of legitimate access
- **Prevention:** Least-privilege roles; nobody can grant more than they hold; approvers differ from initiators, enforced by the policy engine and the database
- **Detection:** Audit trail; alerts for refused role changes. Dismissing an urgent alert needs a recent second factor and is recorded
- **Recovery:** Remove the member; their open invitations are withdrawn automatically
- **Residual risk:** The operator with the owner role can do anything to the database

## 7. Supply-chain attacks

- **Attack surface:** npm packages, GitHub Actions, images
- **Security boundary:** Build → runtime
- **Potential impact:** Malicious code in SOLVEN
- **Prevention:** Exact versions and lockfile; install scripts disabled in CI; Actions pinned to commits; few dependencies
- **Detection:** Weekly audit and Dependabot
- **Recovery:** Revert, rotate every secret, rebuild
- **Residual risk:** A malicious release can land before anyone reports it

## 8. Dependency compromise

- **Attack surface:** Same as above, through known flaws
- **Security boundary:** Build → runtime
- **Potential impact:** Exploitable flaw in a library
- **Prevention:** `npm audit` fails the build from moderate severity
- **Detection:** Weekly scheduled CI run
- **Recovery:** Upgrade or remove the package
- **Residual risk:** Flaws nobody has published yet

## 9. Prompt injection

- **Attack surface:** Text an AI agent reads (planned), including bank statement lines, which anyone who pays can write
- **Security boundary:** AI model → SOLVEN
- **Potential impact:** An agent proposes something harmful
- **Prevention:** Agents can never hold approval, freeze, credential or membership permissions; the policy engine takes no free text
- **Detection:** Planned: tool-call audit
- **Recovery:** Suspend the agent; freeze it
- **Residual risk:** A harmful proposal can still look reasonable to the person approving it

## 10. Malicious model outputs

- **Attack surface:** Model responses (planned)
- **Security boundary:** AI model → SOLVEN
- **Potential impact:** Invalid or hostile instructions
- **Prevention:** The policy engine is a pure function that never reads model output; planned: strict output schemas
- **Detection:** Planned: validation failures recorded
- **Recovery:** Switch or disable the provider
- **Residual risk:** Not built yet, so not tested end to end

## 11. Tool abuse

- **Attack surface:** Agent tools (planned)
- **Security boundary:** Agent → tools
- **Potential impact:** An agent does more than intended
- **Prevention:** Autonomy levels cap what an agent can be granted; levels 0–1 cannot propose
- **Detection:** Planned: per-call audit
- **Recovery:** Suspend the agent
- **Residual risk:** Not built yet

## 12. Database compromise

- **Attack surface:** PostgreSQL
- **Security boundary:** API → database
- **Potential impact:** Disclosure or alteration of records
- **Prevention:** Restricted API role; row-level security; secrets encrypted with a key held elsewhere
- **Detection:** Audit chain verification finds edits, gaps and reordering
- **Recovery:** Restore from backup; compare exported audit hashes
- **Residual risk:** The owner role could rebuild a whole chain, or cut off its end, without being noticed

## 13. Network interception

- **Attack surface:** Browser ↔ proxy ↔ API ↔ database
- **Security boundary:** Network
- **Potential impact:** Stolen sessions or data
- **Prevention:** https required in production; HSTS; `Secure` cookies
- **Detection:** None in SOLVEN
- **Recovery:** Revoke sessions; rotate secrets
- **Residual risk:** TLS is set up outside SOLVEN; use TLS to a remote database

## 14. Replay attacks

- **Attack surface:** Codes, invitations, requests
- **Security boundary:** Browser → API
- **Potential impact:** An action repeated without consent
- **Prevention:** One-time codes and invitations are consumed atomically; CSRF header and origin checks
- **Detection:** `auth.mfa_failed`, `access.invitation_refused`
- **Recovery:** Revoke sessions
- **Residual risk:** Only proposals carry an idempotency key; other requests rely on the state they change

## 15. Duplicate transactions

- **Attack surface:** Repeated or simultaneous requests, lost provider answers, duplicate invoices
- **Security boundary:** Browser → API; API → provider
- **Potential impact:** Paying twice
- **Prevention:** Idempotency keys; one state change wins; the provider receives the same key every time; an unknown outcome is never resent; one open payment per invoice; one invoice number per supplier
- **Detection:** Open payments are followed automatically; an unknown outcome raises an urgent alert until it is cleared up
- **Recovery:** Reconcile with the provider; correct with a new, opposite transaction
- **Residual risk:** A real provider could ignore the key, so each one must be tested for this

## 16. Privilege escalation

- **Attack surface:** Roles, invitations, database role
- **Security boundary:** Organisation roles; API → database
- **Potential impact:** Gaining authority
- **Prevention:** Role rules tested for every pair; the API's database role cannot raise its own rights
- **Detection:** `access.role_escalation_refused` is critical
- **Recovery:** Remove the member; review the audit trail
- **Residual risk:** A flaw in `inOrganisation` would matter everywhere, so changes to it need careful review

## 17. Denial of service

- **Attack surface:** Sign-in hashing, large requests, floods
- **Security boundary:** Browser → API
- **Potential impact:** SOLVEN unavailable
- **Prevention:** Rate limits; body limit; timeouts; limited connections
- **Detection:** Readiness check
- **Recovery:** Scale or filter at the proxy; operator commands still work
- **Residual risk:** Large floods need protection in front of SOLVEN

## 18. Ransomware

- **Attack surface:** Server and its backups
- **Security boundary:** Host
- **Potential impact:** Loss of data and service
- **Prevention:** None in SOLVEN
- **Detection:** None in SOLVEN
- **Recovery:** Restore from an offline backup; see DISASTER_RECOVERY.md
- **Residual risk:** Depends entirely on keeping offline backups

## 19. Malicious integrations

- **Attack surface:** Bitcoin data sources, connected banks; later, other providers
- **Security boundary:** Provider → SOLVEN
- **Potential impact:** False balances or confirmations, excessive fees, hidden or invented bank transactions, misuse of bank keys
- **Prevention:** Strict schemas; no redirects; size and time limits; coins checked against their original transactions; fees capped by the approved limit; final only when every source agrees. Banks: no way to pay exists; fixed addresses; keys encrypted and never logged; running balances checked; another account's data refused
- **Detection:** `bitcoin.source_wrong` is critical; sources that disagree are shown; wallet and ledger differences are shown; a bank that changes its history stops the reading and raises an alert
- **Recovery:** Freeze the provider; replace the source in the configuration
- **Residual risk:** Stolen bank keys can be used elsewhere with all the rights the bank gave them, so use keys that can only read. All Bitcoin sources could lie together, or there may be only one. A source can hide coins, which lowers a balance but cannot spend anything

## 20. Blockchain-specific threats

- **Attack surface:** Chain data, unsigned and signed payments, wallet descriptors
- **Security boundary:** Chain → SOLVEN; SOLVEN ↔ owner's wallet
- **Potential impact:** Paying the wrong address, paying twice, recording a payment that is later reversed
- **Prevention:** No keys are held, and pasted keys are refused; a payment is compared with its approval when built and again when signed; partial signatures are refused; a coin is used by one open payment; absence never counts as failure; confirmation depth; test and real coins are separate currencies
- **Detection:** `bitcoin.private_key_refused` and `payments.recipient_changed`; replaced payments are recognised
- **Recovery:** Spend the coins back to yourself; correct the ledger with a new entry
- **Residual risk:** A taken-over SOLVEN could show a false address, so the owner must compare it on their wallet's own screen, and with the recipient. A reversal deeper than the required confirmations is not handled. A freeze cannot stop a wallet that already has the file

## 21. Insider manipulation of records

- **Attack surface:** Ledger and audit trail
- **Security boundary:** Operator → database
- **Potential impact:** Hidden wrongdoing
- **Prevention:** Append-only, hash-chained audit trail
- **Detection:** `verify-audit` command and API
- **Recovery:** Compare with exported hashes
- **Residual risk:** See database compromise. Exports are manual for now

## 22. Cryptographic failures

- **Attack surface:** Encryption, hashing, randomness
- **Security boundary:** Code
- **Potential impact:** Secrets exposed
- **Prevention:** Only Node's OpenSSL; altered ciphertext is refused at every byte; password hashing checked against a second implementation
- **Detection:** Decryption errors
- **Recovery:** Rotate keys; migrate algorithm using the envelope's version
- **Residual risk:** Not independently reviewed

## 23. Altered or hostile statement files

- **Attack surface:** Bank statement files that people import, and the text in them
- **Security boundary:** File → SOLVEN
- **Potential impact:** A missing or false payment goes unnoticed; a wrong entry is posted; the server is slowed or crashed
- **Prevention:** Importing posts nothing; a file's balances must fit its lines; contradictions, document types, deep nesting and oversized files are refused; invisible and direction-changing characters are removed; another account's statement is refused; the file can only be imported by people who may post, with a recent second factor
- **Detection:** The last balance is compared with everything imported; missing payments raise an alert; imports are in the audit trail with the file's fingerprint
- **Recovery:** Remove the import; reverse a wrong entry; download the statement again
- **Residual risk:** Someone who may import can change a file so that it still adds up. Only a direct connection to the bank, or a second person with their own download, would show that
