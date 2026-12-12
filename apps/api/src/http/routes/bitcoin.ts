import { TRANSACTION_STATES } from '@solven/core';
import { z } from 'zod';
import { BITCOIN_NETWORK_IDS } from '../../bitcoin/network.js';
import { type App, metaOf, type Services, sessionOf } from '../context.js';
import { Empty, errors, OrgParams, Timestamp } from '../schemas.js';
import { Money } from './finance.js';

const access = { access: 'session' } as const;
const tags = ['Bitcoin'];

export async function bitcoinRoutes(app: App, { bitcoin, outsideRateLimit }: Services): Promise<void> {
  const outside = { ...access, rateLimit: { max: outsideRateLimit, timeWindow: '1 minute' } };
  const Network = z.enum(BITCOIN_NETWORK_IDS);
  const n = z.number().int();

  app.get(
    '/bitcoin/networks',
    {
      config: access,
      schema: {
        tags,
        summary: 'Bitcoin networks and where they are read from',
        response: {
          200: z.object({
            networks: z.array(
              z.object({
                id: Network,
                name: z.string(),
                currency: z.string(),
                mode: z.enum(['sandbox', 'live']).describe('"live" is real bitcoin, which SOLVEN can only watch'),
                confirmations: n.describe('Needed before a payment is final'),
                sources: z.array(z.string()).describe('Empty when this server is not connected'),
              }),
            ),
          }),
          ...errors,
        },
      },
    },
    async () => ({ networks: bitcoin.networks() }),
  );

  const Rate = z.number().nullable().describe('Satoshis per virtual byte');
  app.get(
    '/bitcoin/networks/:network/status',
    {
      config: outside,
      schema: {
        tags,
        summary: 'What each source says about the network right now',
        params: z.object({ network: Network }),
        response: {
          200: z.object({
            agree: z.boolean().describe('Whether all sources answered and are within one block of each other'),
            feeRate: Rate,
            readAt: Timestamp,
            sources: z.array(z.object({ name: z.string(), height: n.nullable(), blockHash: z.string().nullable(), blockTime: Timestamp.nullable(), feeRate: Rate })),
          }),
          ...errors,
        },
      },
    },
    async (req) => bitcoin.networkStatus(req.params.network),
  );
  app.get(
    '/bitcoin/networks/:network/transactions/:txid',
    {
      config: outside,
      schema: {
        tags,
        summary: 'Look up any Bitcoin transaction',
        params: z.object({ network: Network, txid: z.string().regex(/^[0-9a-f]{64}$/, 'A transaction id is 64 characters, 0-9 and a-f') }),
        response: {
          200: z.object({
            txid: z.string(),
            state: z.enum(['absent', 'pending', 'confirmed']),
            confirmations: n,
            needed: n,
            blockHeight: n.nullable(),
            fee: Money.nullable(),
            outputs: z.array(z.object({ address: z.string().nullable(), amount: Money })),
            sources: z.array(z.string()),
            readAt: Timestamp,
          }),
          ...errors,
        },
      },
    },
    async (req) => bitcoin.transaction(req.params.network, req.params.txid),
  );

  const base = '/organisations/:orgId/bitcoin/wallets';
  const Params = OrgParams.extend({ id: z.uuid() });
  const Wallet = z.object({
    id: z.uuid(),
    name: z.string(),
    network: Network,
    status: z.enum(['active', 'archived']),
    account: z.string(),
    feeAccount: z.string(),
    confirmed: Money.nullable(),
    pending: Money.nullable().describe('On its way in (or out, if negative)'),
    ledgerBalance: Money.describe("SOLVEN's own record of this account"),
    difference: Money.nullable().describe('Wallet minus ledger; anything but zero needs an entry or a look'),
    blockHeight: n.nullable(),
    refreshedAt: Timestamp.nullable(),
    unfinishedPayments: n,
  });
  app.get(
    base,
    { config: access, schema: { tags, summary: 'List linked wallets', params: OrgParams, response: { 200: z.object({ wallets: z.array(Wallet) }), ...errors } } },
    async (req) => ({
      wallets: await bitcoin.wallets(sessionOf(req), req.params.orgId),
    }),
  );
  app.post(
    base,
    {
      config: access,
      schema: {
        tags,
        summary: 'Link a wallet to watch, by its public descriptor',
        params: OrgParams,
        body: z.strictObject({
          name: z.string().trim().min(1).max(100),
          network: Network,
          descriptor: z.string().min(1).max(500).describe('wpkh([…/84h/…]…/<0;1>/*)#checksum. Public only: private keys are refused'),
          ledgerAccountId: z.uuid(),
          feeAccountId: z.uuid(),
        }),
        response: { 201: z.object({ id: z.uuid(), firstAddress: z.string().describe("Compare with the first address in the owner's wallet") }), ...errors },
      },
    },
    async (req, reply) => reply.status(201).send(await bitcoin.linkWallet(sessionOf(req), req.params.orgId, req.body, metaOf(req))),
  );
  app.post(
    `${base}/:id/refresh`,
    { config: outside, schema: { tags, summary: "Read a wallet's balance from the network", params: Params, response: { 204: Empty, ...errors } } },
    async (req, reply) => {
      await bitcoin.refresh(sessionOf(req), req.params.orgId, req.params.id);
      return reply.status(204).send(null);
    },
  );
  app.get(
    `${base}/:id/receive`,
    { config: access, schema: { tags, summary: 'The next unused address', params: Params, response: { 200: z.object({ address: z.string(), index: n }), ...errors } } },
    async (req) => bitcoin.receiveAddress(sessionOf(req), req.params.orgId, req.params.id),
  );
  app.post(`${base}/:id/archive`, { config: access, schema: { tags, summary: 'Stop using a wallet', params: Params, response: { 204: Empty, ...errors } } }, async (req, reply) => {
    await bitcoin.archive(sessionOf(req), req.params.orgId, req.params.id, metaOf(req));
    return reply.status(204).send(null);
  });

  const payment = '/organisations/:orgId/transactions/:id/bitcoin';
  app.post(
    `${payment}/unsigned`,
    {
      config: access,
      schema: {
        tags,
        summary: 'Get the unsigned payment (PSBT) to sign in your own wallet',
        params: Params,
        response: { 200: z.object({ psbt: z.string().describe('Base64'), txid: z.string() }), ...errors },
      },
    },
    async (req) => bitcoin.giveOut(sessionOf(req), req.params.orgId, req.params.id, metaOf(req)),
  );
  app.post(
    `${payment}/signed`,
    {
      config: outside,
      // A signed payment carries the full history of every coin it spends.
      bodyLimit: 8 * 1024 * 1024,
      schema: {
        tags,
        summary: 'Check a signed payment and send it to the network',
        params: Params,
        body: z.strictObject({ signed: z.string().min(1).max(8_000_000).describe('Signed PSBT in base64, or the final transaction in hex') }),
        response: { 200: z.object({ sent: z.boolean(), message: z.string() }), ...errors },
      },
    },
    async (req) => bitcoin.send(sessionOf(req), req.params.orgId, req.params.id, req.body.signed, metaOf(req)),
  );
  app.post(
    `${payment}/withdraw`,
    {
      config: outside,
      schema: {
        tags,
        summary: 'Give up a prepared payment that was never given out',
        params: Params,
        response: { 200: z.object({ state: z.enum(TRANSACTION_STATES) }), ...errors },
      },
    },
    async (req) => bitcoin.withdraw(sessionOf(req), req.params.orgId, req.params.id, metaOf(req)),
  );
}
