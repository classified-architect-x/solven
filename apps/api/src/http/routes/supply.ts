import { TRANSACTION_STATES } from '@solven/core';
import { z } from 'zod';
import { type App, metaOf, type Services, sessionOf } from '../context.js';
import { Empty, errors, OrgParams, Timestamp } from '../schemas.js';
import { Amount, CurrencyCode, Money } from './finance.js';

const access = { access: 'session' } as const;
const base = '/organisations/:orgId/supply';
const tags = ['Supply chain'];

export async function supplyRoutes(app: App, { supply }: Services): Promise<void> {
  const Id = z.object({ id: z.uuid() });
  const Params = OrgParams.extend({ id: z.uuid() });
  const Day = z.iso.date();
  const Quantity = z.number().int().min(1).max(1_000_000_000);
  const Discrepancies = z.array(z.object({ code: z.string(), explanation: z.string() }));
  const Matched = z.object({ status: z.enum(['matched', 'disputed']), discrepancies: Discrepancies });
  const State = z.enum(TRANSACTION_STATES);

  const Order = z.object({
    id: z.uuid(),
    number: z.string(),
    supplier: z.string(),
    currency: z.string(),
    status: z.enum(['draft', 'approved', 'cancelled']),
    expectedOn: z.string().nullable(),
    createdBy: z.string(),
    approvedBy: z.string().nullable(),
    createdAt: Timestamp,
    delivery: z.enum(['none', 'partial', 'complete']),
    late: z.boolean(),
    total: Money,
    lines: z.array(z.object({ id: z.uuid(), description: z.string(), quantity: z.number(), unitPrice: Money, received: z.number(), invoiced: z.number() })),
  });
  const Invoice = z.object({
    id: z.uuid(),
    number: z.string(),
    supplier: z.string(),
    orderNumber: z.string(),
    total: Money,
    dueOn: z.string().nullable(),
    status: z.enum(['matched', 'disputed', 'cancelled']),
    discrepancies: Discrepancies,
    transactionId: z.uuid().nullable(),
    paymentState: State.nullable(),
    overdue: z.boolean(),
    createdAt: Timestamp,
  });
  const NewOrder = z.strictObject({
    supplierId: z.uuid(),
    number: z.string().trim().min(1).max(40),
    currency: CurrencyCode,
    expectedOn: Day.optional(),
    lines: z
      .array(z.strictObject({ description: z.string().trim().min(1).max(200), quantity: Quantity, unitPrice: Amount }))
      .min(1)
      .max(200),
  });
  const NewDelivery = z.strictObject({
    note: z.string().trim().max(500).optional(),
    lines: z
      .array(z.strictObject({ orderLineId: z.uuid(), quantity: Quantity }))
      .min(1)
      .max(200),
  });
  const NewInvoice = z.strictObject({
    number: z.string().trim().min(1).max(60),
    currency: CurrencyCode,
    total: Amount,
    dueOn: Day.optional(),
    lines: z
      .array(z.strictObject({ orderLineId: z.uuid(), quantity: Quantity, unitPrice: Amount }))
      .min(1)
      .max(200),
  });

  app.get(
    base,
    {
      config: access,
      schema: {
        tags,
        summary: 'Orders, deliveries and invoices',
        params: OrgParams,
        response: { 200: z.object({ orders: z.array(Order), invoices: z.array(Invoice) }), ...errors },
      },
    },
    async (req) => supply.overview(sessionOf(req), req.params.orgId),
  );
  app.post(
    `${base}/orders`,
    { config: access, schema: { tags, summary: 'Draft a purchase order', params: OrgParams, body: NewOrder, response: { 201: Id, ...errors } } },
    async (req, reply) => reply.status(201).send(await supply.createOrder(sessionOf(req), req.params.orgId, req.body, metaOf(req))),
  );
  app.post(
    `${base}/orders/:id/decision`,
    {
      config: access,
      schema: {
        tags,
        summary: 'Approve or cancel a draft; never approve your own',
        params: Params,
        body: z.strictObject({ decision: z.enum(['approve', 'cancel']) }),
        response: { 204: Empty, ...errors },
      },
    },
    async (req, reply) => {
      await supply.decideOrder(sessionOf(req), req.params.orgId, req.params.id, req.body.decision, metaOf(req));
      return reply.status(204).send(null);
    },
  );
  app.post(
    `${base}/orders/:id/deliveries`,
    { config: access, schema: { tags, summary: 'Record goods received', params: Params, body: NewDelivery, response: { 201: Id, ...errors } } },
    async (req, reply) => reply.status(201).send(await supply.recordDelivery(sessionOf(req), req.params.orgId, req.params.id, req.body, metaOf(req))),
  );
  app.post(
    `${base}/orders/:id/invoices`,
    {
      config: access,
      schema: { tags, summary: 'Record an invoice and match it', params: Params, body: NewInvoice, response: { 201: Matched.extend({ id: z.uuid() }), ...errors } },
    },
    async (req, reply) => reply.status(201).send(await supply.addInvoice(sessionOf(req), req.params.orgId, req.params.id, req.body, metaOf(req))),
  );
  app.post(
    `${base}/invoices/:id/match`,
    { config: access, schema: { tags, summary: 'Match a disputed invoice again', params: Params, response: { 200: Matched, ...errors } } },
    async (req) => supply.rematch(sessionOf(req), req.params.orgId, req.params.id),
  );
  app.post(
    `${base}/invoices/:id/cancel`,
    { config: access, schema: { tags, summary: 'Cancel an unpaid invoice', params: Params, response: { 204: Empty, ...errors } } },
    async (req, reply) => {
      await supply.cancelInvoice(sessionOf(req), req.params.orgId, req.params.id, metaOf(req));
      return reply.status(204).send(null);
    },
  );
  app.post(
    `${base}/invoices/:id/pay`,
    {
      config: access,
      schema: {
        tags,
        summary: 'Propose paying a matched invoice',
        params: Params,
        body: z.strictObject({ sourceAccountId: z.uuid(), destinationAccountId: z.uuid(), feeLimit: Amount.optional() }),
        response: { 201: z.object({ transactionId: z.uuid(), state: State }), ...errors },
      },
    },
    async (req, reply) => reply.status(201).send(await supply.pay(sessionOf(req), req.params.orgId, req.params.id, req.body, metaOf(req))),
  );
}
