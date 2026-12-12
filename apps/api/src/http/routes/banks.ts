import { z } from 'zod';
import { type App, metaOf, type Services, sessionOf } from '../context.js';
import { Empty, errors, OrgParams, Timestamp } from '../schemas.js';

const access = { access: 'session' } as const;
const tags = ['Bank connections'];

export async function bankRoutes(app: App, { banks, outsideRateLimit }: Services): Promise<void> {
  const asksBank = { ...access, rateLimit: { max: outsideRateLimit, timeWindow: '1 minute' } };
  const base = '/organisations/:orgId/bank-connections';
  const One = OrgParams.extend({ id: z.uuid() });
  const FeedParams = One.extend({ feedId: z.uuid() });
  const Mode = z.enum(['sandbox']).describe('A test bank with made-up money. Real accounts cannot be connected yet');

  const Bank = z.object({ id: z.string(), name: z.string(), mode: Mode, help: z.url(), keys: z.array(z.object({ id: z.string(), label: z.string() })) });
  app.get('/banks', { config: access, schema: { tags, summary: 'Banks that SOLVEN can read', response: { 200: z.object({ banks: z.array(Bank) }), ...errors } } }, async () => ({
    banks: banks.banks,
  }));

  const Feed = z.object({
    id: z.uuid(),
    ledgerAccountId: z.uuid(),
    ledgerAccount: z.string(),
    bankAccount: z.string(),
    startsOn: z.iso.date(),
    lastReadAt: Timestamp.nullable(),
    failingSince: Timestamp.nullable(),
    stoppedAt: Timestamp.nullable().describe('Reading waits until a person has looked at it'),
    note: z.string().nullable(),
  });
  const Connection = z.object({
    id: z.uuid(),
    bank: z.string(),
    bankName: z.string(),
    mode: Mode,
    name: z.string(),
    canPay: z.boolean().describe('These keys would also allow payments. SOLVEN never makes any, but keys that can only read are safer'),
    keysErased: z.boolean(),
    createdAt: Timestamp,
    createdBy: z.string(),
    feeds: z.array(Feed),
  });
  app.get(
    base,
    {
      config: access,
      schema: { tags, summary: 'Connected banks and the accounts read from them', params: OrgParams, response: { 200: z.object({ connections: z.array(Connection) }), ...errors } },
    },
    async (req) => ({ connections: await banks.list(sessionOf(req), req.params.orgId) }),
  );

  const Keys = z.record(z.string().regex(/^[A-Za-z]{1,30}$/), z.string().trim().min(1).max(2_000)).describe('Tried once, then stored encrypted. Never shown again');
  const CanPay = z.object({ canPay: z.boolean() });
  app.post(
    base,
    {
      config: asksBank,
      schema: {
        tags,
        summary: 'Connect a bank, for reading only',
        params: OrgParams,
        body: z.strictObject({ bank: z.string().max(40), name: z.string().trim().min(1).max(100), keys: Keys }),
        response: { 201: CanPay.extend({ id: z.uuid() }), ...errors },
      },
    },
    async (req, reply) => reply.status(201).send(await banks.connect(sessionOf(req), req.params.orgId, req.body, metaOf(req))),
  );
  app.put(
    `${base}/:id/keys`,
    { config: asksBank, schema: { tags, summary: 'Replace the keys of a connection', params: One, body: z.strictObject({ keys: Keys }), response: { 200: CanPay, ...errors } } },
    async (req) => banks.replaceKeys(sessionOf(req), req.params.orgId, req.params.id, req.body.keys, metaOf(req)),
  );
  app.delete(
    `${base}/:id`,
    { config: access, schema: { tags, summary: 'Disconnect a bank and erase its keys', params: One, response: { 204: Empty, ...errors } } },
    async (req, reply) => {
      await banks.disconnect(sessionOf(req), req.params.orgId, req.params.id, metaOf(req));
      return reply.status(204).send(null);
    },
  );

  const BankAccount = z.object({ id: z.string(), name: z.string(), ending: z.string(), readInto: z.string().nullable().describe('The ledger account it is already read into') });
  app.get(
    `${base}/:id/accounts`,
    {
      config: asksBank,
      schema: { tags, summary: 'Ask the bank which accounts these keys can see', params: One, response: { 200: z.object({ accounts: z.array(BankAccount) }), ...errors } },
    },
    async (req) => ({ accounts: await banks.accounts(sessionOf(req), req.params.orgId, req.params.id) }),
  );
  app.post(
    `${base}/:id/feeds`,
    {
      config: asksBank,
      schema: {
        tags,
        summary: 'Read a bank account into a ledger account from now on',
        params: One,
        body: z.strictObject({ bankAccountId: z.string().min(1).max(100), ledgerAccountId: z.uuid(), startsOn: z.iso.date() }),
        response: { 201: z.object({ id: z.uuid() }), ...errors },
      },
    },
    async (req, reply) => reply.status(201).send(await banks.link(sessionOf(req), req.params.orgId, req.params.id, req.body, metaOf(req))),
  );
  app.delete(
    `${base}/:id/feeds/:feedId`,
    { config: access, schema: { tags, summary: 'Stop reading a bank account', params: FeedParams, response: { 204: Empty, ...errors } } },
    async (req, reply) => {
      await banks.unlink(sessionOf(req), req.params.orgId, req.params.id, req.params.feedId, metaOf(req));
      return reply.status(204).send(null);
    },
  );
  const n = z.number().int();
  const Result = z.object({
    outcome: z.enum(['kept', 'nothing_new', 'history_changed', 'failed']),
    added: n.optional(),
    matched: n.optional(),
    missing: n.optional().describe('Transactions that the bank sent before and does not send any more'),
    notes: z.array(z.string()).optional(),
    message: z.string().optional(),
  });
  app.post(
    `${base}/:id/feeds/:feedId/read`,
    { config: asksBank, schema: { tags, summary: 'Read now instead of waiting', params: FeedParams, response: { 200: Result, ...errors } } },
    async (req) => {
      const r = await banks.readNow(sessionOf(req), req.params.orgId, req.params.id, req.params.feedId, metaOf(req));
      return r.outcome === 'failed' ? r : { ...r, notes: [...(r.notes ?? [])] };
    },
  );
}
