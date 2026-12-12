import { ACCOUNT_TYPES, TRANSACTION_STATES } from '@solven/core';
import { z } from 'zod';
import { BITCOIN_NETWORK_IDS } from '../../bitcoin/network.js';
import { AppError } from '../../errors.js';
import { organisationOverview, securityEvents } from '../../overview.js';
import { type App, metaOf, type Services, sessionOf } from '../context.js';
import { Empty, errors, OrgParams, Reason, Timestamp } from '../schemas.js';

const access = { access: 'session' } as const;
const base = '/organisations/:orgId';

/** Amounts travel as decimal strings, so that no consumer can lose precision. */
export const Amount = z.string().regex(/^\d{1,30}(\.\d{1,18})?$/, 'Use a plain number such as 1250.00');
export const CurrencyCode = z.string().regex(/^[A-Z]{3,5}$/);
export const Money = z.object({ amount: z.string(), minor: z.string(), currency: z.string() });
const State = z.enum(TRANSACTION_STATES);
const Id = z.object({ id: z.uuid() });

export async function financeRoutes(app: App, s: Services): Promise<void> {
  overviewRoutes(app, s);
  ledgerRoutes(app, s);
  settingsRoutes(app, s);
  transactionRoutes(app, s);
}

function overviewRoutes(app: App, s: Services): void {
  const n = z.number().int();
  const Overview = z.object({
    awaitingApproval: n,
    underReview: n,
    readyToExecute: n,
    unresolved: n,
    inWallet: n.describe('Bitcoin payments waiting for a signature or for confirmations'),
    onHold: n,
    settled: n,
    activeFreezes: n,
    disputedInvoices: n,
    overdueInvoices: n,
    draftOrders: n,
    members: n,
    accounts: n,
    limitsSet: z.boolean(),
  });
  app.get(
    `${base}/overview`,
    { config: access, schema: { tags: ['Overview'], summary: 'What needs attention', params: OrgParams, response: { 200: Overview, ...errors } } },
    async (req) => organisationOverview(s, sessionOf(req), req.params.orgId),
  );

  const Event = z.object({ id: z.string(), at: Timestamp, severity: z.enum(['info', 'warning', 'critical']), type: z.string(), who: z.string().nullable() });
  app.get(
    `${base}/security-events`,
    {
      config: access,
      schema: { tags: ['Overview'], summary: 'Refused access and other security signals', params: OrgParams, response: { 200: z.object({ events: z.array(Event) }), ...errors } },
    },
    async (req) => ({
      events: await securityEvents(s, sessionOf(req), req.params.orgId),
    }),
  );

  const Provider = z.object({ id: z.string(), name: z.string(), mode: z.enum(['simulated', 'sandbox', 'live']) });
  app.get(
    '/payment-connections',
    { config: access, schema: { tags: ['Overview'], summary: 'Which payment connections exist', response: { 200: z.object({ connections: z.array(Provider) }), ...errors } } },
    async () => ({ connections: s.payments.connections }),
  );
}

function ledgerRoutes(app: App, { ledger }: Services): void {
  const tags = ['Ledger'];
  const Type = z.enum(ACCOUNT_TYPES as [string, ...string[]] as unknown as ['ASSET', 'LIABILITY', 'EQUITY', 'REVENUE', 'EXPENSE']);
  const Account = z.object({
    id: z.uuid(),
    code: z.string(),
    name: z.string(),
    type: Type,
    currency: z.string(),
    status: z.enum(['active', 'closed']),
    frozen: z.boolean(),
    ledgerBalance: Money.describe("SOLVEN's own record, not a bank's"),
    held: Money.describe('Set aside for approved payments'),
    available: Money,
  });
  const NewAccount = z.strictObject({ code: z.string().regex(/^[A-Z0-9][A-Z0-9-]{0,29}$/), name: z.string().trim().min(1).max(100), type: Type, currency: CurrencyCode });
  const Direction = z.enum(['DEBIT', 'CREDIT']);
  const NewEntry = z.strictObject({
    description: z.string().trim().min(1).max(200),
    happenedOn: z.iso.date().optional().describe('The day it really happened, if not today'),
    lines: z
      .array(z.strictObject({ accountId: z.uuid(), direction: Direction, amount: Amount }))
      .min(2)
      .max(100),
  });
  const Entry = z.object({
    id: z.uuid(),
    number: z.number().int(),
    kind: z.string(),
    description: z.string(),
    transactionId: z.uuid().nullable(),
    reversed: z.boolean(),
    happenedOn: z.iso.date().nullable().describe('The day it really happened, if that is not the day it was posted'),
    postedAt: Timestamp,
    postedBy: z.string(),
    lines: z.array(z.object({ accountId: z.uuid(), code: z.string(), name: z.string(), direction: Direction, amount: Money })),
  });
  const Query = z.object({ before: z.coerce.number().int().positive().optional(), limit: z.coerce.number().int().min(1).max(200).default(50), accountId: z.uuid().optional() });

  app.get(
    `${base}/accounts`,
    { config: access, schema: { tags, summary: 'List ledger accounts and balances', params: OrgParams, response: { 200: z.object({ accounts: z.array(Account) }), ...errors } } },
    async (req) => ({
      accounts: await ledger.accounts(sessionOf(req), req.params.orgId),
    }),
  );
  app.post(
    `${base}/accounts`,
    { config: access, schema: { tags, summary: 'Open a ledger account', params: OrgParams, body: NewAccount, response: { 201: Id, ...errors } } },
    async (req, reply) => reply.status(201).send(await ledger.createAccount(sessionOf(req), req.params.orgId, req.body, metaOf(req))),
  );
  app.post(
    `${base}/accounts/:id/close`,
    { config: access, schema: { tags, summary: 'Close an empty account', params: OrgParams.extend({ id: z.uuid() }), response: { 204: Empty, ...errors } } },
    async (req, reply) => {
      await ledger.closeAccount(sessionOf(req), req.params.orgId, req.params.id, metaOf(req));
      return reply.status(204).send(null);
    },
  );
  app.get(
    `${base}/journal`,
    {
      config: access,
      schema: { tags, summary: 'Read journal entries, newest first', params: OrgParams, querystring: Query, response: { 200: z.object({ entries: z.array(Entry) }), ...errors } },
    },
    async (req) => {
      const entries = await ledger.entries(sessionOf(req), req.params.orgId, req.query);
      return { entries: entries.map((e) => ({ ...e, postedAt: e.postedAt.toISOString() })) };
    },
  );
  app.post(
    `${base}/journal`,
    { config: access, schema: { tags, summary: 'Post a balanced entry by hand', params: OrgParams, body: NewEntry, response: { 201: Id, ...errors } } },
    async (req, reply) => reply.status(201).send(await ledger.post(sessionOf(req), req.params.orgId, req.body, metaOf(req))),
  );
  app.post(
    `${base}/journal/:id/reverse`,
    {
      config: access,
      schema: {
        tags,
        summary: 'Reverse an entry posted by hand',
        params: OrgParams.extend({ id: z.uuid() }),
        body: z.strictObject({ reason: Reason }),
        response: { 201: Id, ...errors },
      },
    },
    async (req, reply) => reply.status(201).send(await ledger.reverse(sessionOf(req), req.params.orgId, req.params.id, req.body.reason, metaOf(req))),
  );
}

function settingsRoutes(app: App, { paymentSettings }: Services): void {
  const tags = ['Recipients and limits'];
  const Limit = z.object({
    currency: z.string(),
    version: z.number().int(),
    perTransactionMax: Money,
    dailyMax: Money,
    autoApproveMax: Money,
    dualApprovalMin: Money,
    setBy: z.string(),
    setAt: Timestamp,
  });
  const NewLimit = z.strictObject({ currency: CurrencyCode, perTransactionMax: Amount, dailyMax: Amount, autoApproveMax: Amount, dualApprovalMin: Amount });
  const Status = z.enum(['active', 'disabled']);
  const Recipient = z.object({
    id: z.uuid(),
    name: z.string(),
    country: z.string(),
    currency: z.string(),
    accountHint: z.string(),
    status: Status,
    createdAt: Timestamp,
    detailsChangedAt: Timestamp.nullable(),
  });
  const AccountNumber = z
    .string()
    .regex(/^[A-Za-z0-9]{6,90}$/, 'Use letters and digits only, with no spaces')
    .describe('Encrypted on arrival; only the last four characters are shown again');
  const NewRecipient = z.strictObject({ name: z.string().trim().min(1).max(140), country: z.string().regex(/^[A-Z]{2}$/), currency: CurrencyCode, accountNumber: AccountNumber });
  const Params = OrgParams.extend({ id: z.uuid() });

  app.get(
    `${base}/limits`,
    { config: access, schema: { tags, summary: 'Show payment limits', params: OrgParams, response: { 200: z.object({ limits: z.array(Limit) }), ...errors } } },
    async (req) => ({
      limits: await paymentSettings.limits(sessionOf(req), req.params.orgId),
    }),
  );
  app.put(
    `${base}/limits`,
    {
      config: access,
      schema: {
        tags,
        summary: 'Set limits for a currency; without any, nothing may move',
        params: OrgParams,
        body: NewLimit,
        response: { 200: z.object({ version: z.number().int() }), ...errors },
      },
    },
    async (req) => paymentSettings.setLimits(sessionOf(req), req.params.orgId, req.body, metaOf(req)),
  );
  app.get(
    `${base}/recipients`,
    { config: access, schema: { tags, summary: 'List recipients', params: OrgParams, response: { 200: z.object({ recipients: z.array(Recipient) }), ...errors } } },
    async (req) => ({
      recipients: await paymentSettings.beneficiaries(sessionOf(req), req.params.orgId),
    }),
  );
  app.post(
    `${base}/recipients`,
    { config: access, schema: { tags, summary: 'Add a recipient or supplier', params: OrgParams, body: NewRecipient, response: { 201: Id, ...errors } } },
    async (req, reply) => reply.status(201).send(await paymentSettings.addBeneficiary(sessionOf(req), req.params.orgId, req.body, metaOf(req))),
  );
  app.put(
    `${base}/recipients/:id/account`,
    {
      config: access,
      schema: { tags, summary: "Change a recipient's account number", params: Params, body: z.strictObject({ accountNumber: AccountNumber }), response: { 204: Empty, ...errors } },
    },
    async (req, reply) => {
      await paymentSettings.changeAccount(sessionOf(req), req.params.orgId, req.params.id, req.body.accountNumber, metaOf(req));
      return reply.status(204).send(null);
    },
  );
  app.put(
    `${base}/recipients/:id/status`,
    { config: access, schema: { tags, summary: 'Enable or disable a recipient', params: Params, body: z.strictObject({ status: Status }), response: { 204: Empty, ...errors } } },
    async (req, reply) => {
      await paymentSettings.setStatus(sessionOf(req), req.params.orgId, req.params.id, req.body.status, metaOf(req));
      return reply.status(204).send(null);
    },
  );
}

function transactionRoutes(app: App, { payments }: Services): void {
  const tags = ['Transactions'];
  const Transaction = z.object({
    id: z.uuid(),
    kind: z.enum(['internal_transfer', 'external_payment']),
    state: State,
    amount: Money,
    feeLimit: Money.nullable().describe('The most that may be paid in network fees'),
    feePaid: Money.nullable().describe('What was paid in network fees'),
    reference: z.string(),
    provider: z.string(),
    providerMode: z.enum(['internal', 'simulated', 'sandbox', 'live']).describe('Only "live" ever means real money'),
    providerReference: z.string().nullable(),
    outcomeNote: z.string().nullable(),
    lastCheckedAt: Timestamp.nullable().describe('When the provider or network was last asked'),
    lastAnswer: z.string().nullable(),
    initiatedBy: z.object({ id: z.uuid(), name: z.string() }),
    reviewedBy: z.string().nullable(),
    source: z.string(),
    destination: z.string(),
    beneficiary: z.string().nullable(),
    requiredApprovals: z.number().int(),
    approvalCount: z.number().int(),
    entryNumber: z.number().int().nullable(),
    createdAt: Timestamp,
    executedAt: Timestamp.nullable(),
    finishedAt: Timestamp.nullable(),
  });
  const Bitcoin = z.object({
    network: z.enum(BITCOIN_NETWORK_IDS),
    wallet: z.string(),
    status: z.enum(['prepared', 'given_out', 'sent', 'withdrawn', 'finished']),
    txid: z.string(),
    recipientAddress: z.string(),
    amount: Money,
    fee: Money,
    change: z.object({ address: z.string(), amount: Money }).nullable(),
    coins: z.number().int(),
    virtualSize: z.number().int(),
    preparedAt: Timestamp,
    givenOutAt: Timestamp.nullable(),
    sentAt: Timestamp.nullable(),
  });
  const Detail = Transaction.extend({
    bitcoin: Bitcoin.nullable().describe('For Bitcoin payments: what to compare with your own wallet before signing'),
    history: z.array(z.object({ seq: z.number().int(), from: z.string().nullable(), to: z.string(), reason: z.string(), actor: z.string(), at: Timestamp })),
    approvals: z.array(z.object({ name: z.string(), note: z.string().nullable(), at: Timestamp })),
    evaluation: z
      .object({
        stage: z.string(),
        decision: z.string(),
        at: Timestamp,
        checks: z.array(z.object({ id: z.string(), passed: z.boolean(), message: z.string() })),
        risk: z.object({ level: z.string(), score: z.number(), factors: z.array(z.object({ code: z.string(), explanation: z.string() })) }).nullable(),
      })
      .nullable(),
  });
  const Proposal = z.strictObject({
    kind: z.enum(['internal_transfer', 'external_payment']),
    sourceAccountId: z.uuid(),
    destinationAccountId: z.uuid(),
    beneficiaryId: z.uuid().optional(),
    amount: Amount,
    currency: CurrencyCode,
    reference: z.string().trim().min(1).max(140),
    feeLimit: Amount.optional().describe('Bitcoin only: the most that may be paid in network fees'),
  });
  const Params = OrgParams.extend({ id: z.uuid() });
  const Moved = z.object({ state: State });
  const one = `${base}/transactions/:id`;

  app.get(
    `${base}/transactions`,
    {
      config: access,
      schema: {
        tags,
        summary: 'List transactions',
        params: OrgParams,
        querystring: z.object({ state: State.optional(), limit: z.coerce.number().int().min(1).max(200).default(100) }),
        response: { 200: z.object({ transactions: z.array(Transaction) }), ...errors },
      },
    },
    async (req) => ({
      transactions: await payments.list(sessionOf(req), req.params.orgId, req.query),
    }),
  );
  app.get(one, { config: access, schema: { tags, summary: 'The full record of one transaction', params: Params, response: { 200: Detail, ...errors } } }, async (req) =>
    payments.get(sessionOf(req), req.params.orgId, req.params.id),
  );

  app.post(
    `${base}/transactions`,
    {
      config: access,
      schema: {
        tags,
        summary: 'Propose a transaction; needs an Idempotency-Key header and moves nothing',
        params: OrgParams,
        body: Proposal,
        response: { 200: Moved.extend({ id: z.uuid(), repeated: z.boolean() }), 201: Moved.extend({ id: z.uuid(), repeated: z.boolean() }), ...errors },
      },
    },
    async (req, reply) => {
      const key = req.headers['idempotency-key'];
      if (typeof key !== 'string' || !/^[A-Za-z0-9_-]{8,80}$/.test(key))
        throw new AppError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Send an Idempotency-Key header of 8 to 80 letters, digits, hyphens or underscores.');
      const result = await payments.propose(sessionOf(req), req.params.orgId, req.body, key, metaOf(req));
      return reply.status(result.repeated ? 200 : 201).send(result);
    },
  );

  const Note = z.strictObject({ note: z.string().trim().max(500).optional() });
  const Because = z.strictObject({ reason: Reason });
  app.post(
    `${one}/approve`,
    { config: access, schema: { tags, summary: 'Approve; never your own', params: Params, body: Note, response: { 200: Moved, ...errors } } },
    async (req) => payments.approve(sessionOf(req), req.params.orgId, req.params.id, req.body.note, metaOf(req)),
  );
  app.post(`${one}/reject`, { config: access, schema: { tags, summary: 'Reject', params: Params, body: Because, response: { 200: Moved, ...errors } } }, async (req) =>
    payments.reject(sessionOf(req), req.params.orgId, req.params.id, req.body.reason, metaOf(req)),
  );
  app.post(
    `${one}/clear-review`,
    { config: access, schema: { tags, summary: 'Clear a flagged transaction to go on to approval', params: Params, body: Because, response: { 200: Moved, ...errors } } },
    async (req) => payments.clearReview(sessionOf(req), req.params.orgId, req.params.id, req.body.reason, metaOf(req)),
  );
  app.post(
    `${one}/reevaluate`,
    { config: access, schema: { tags, summary: 'Check a transaction on hold again', params: Params, response: { 200: Moved, ...errors } } },
    async (req) => payments.reevaluate(sessionOf(req), req.params.orgId, req.params.id),
  );
  app.post(
    `${one}/cancel`,
    { config: access, schema: { tags, summary: 'Cancel before it is carried out', params: Params, body: Because, response: { 200: Moved, ...errors } } },
    async (req) => payments.cancel(sessionOf(req), req.params.orgId, req.params.id, req.body.reason, metaOf(req)),
  );
  app.post(`${one}/execute`, { config: access, schema: { tags, summary: 'Carry out an approved transaction', params: Params, response: { 200: Moved, ...errors } } }, async (req) =>
    payments.execute(sessionOf(req), req.params.orgId, req.params.id, metaOf(req)),
  );
  app.post(
    `${one}/reconcile`,
    {
      config: access,
      schema: { tags, summary: 'Ask the provider what happened; never resends', params: Params, response: { 200: Moved.extend({ answer: z.string() }), ...errors } },
    },
    async (req) => payments.reconcile(sessionOf(req), req.params.orgId, req.params.id, metaOf(req)),
  );
}
