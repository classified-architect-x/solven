import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Business, ok } from './support/business.js';
import { World } from './support/harness.js';

let w: World;
let b: Business;
let supplier: string;
let url: string;
let count = 0;
beforeAll(async () => {
  w = await World.start();
  b = await Business.open(w);
  supplier = await b.recipient();
  url = `${b.url}/supply`;
});
afterAll(() => w.stop());

type Line = { id: string };
/** An approved order for 10 bags at 25.00 and 4 drums at 100.00. */
async function order(): Promise<{ id: string; bags: string; drums: string }> {
  const number = `PO-${++count}`;
  const lines = [
    { description: 'Bags', quantity: 10, unitPrice: '25.00' },
    { description: 'Drums', quantity: 4, unitPrice: '100.00' },
  ];
  const { id } = ok(await b.treasurer.post(`${url}/orders`, { supplierId: supplier, number, currency: 'ZAR', expectedOn: '2026-01-31', lines }));
  ok(await b.approver.post(`${url}/orders/${id}/decision`, { decision: 'approve' }));
  const found = ok(await b.owner.get(url)).orders.find((o: Line) => o.id === id);
  return { id, bags: found.lines[0].id, drums: found.lines[1].id };
}
const deliver = (id: string, lines: [string, number][]) =>
  b.treasurer.post(`${url}/orders/${id}/deliveries`, { lines: lines.map(([orderLineId, quantity]) => ({ orderLineId, quantity })) });
const invoice = (id: string, total: string, lines: [string, number, string][], number = `INV-${++count}`) =>
  b.treasurer.post(`${url}/orders/${id}/invoices`, {
    number,
    currency: 'ZAR',
    total,
    dueOn: '2026-02-28',
    lines: lines.map(([orderLineId, quantity, unitPrice]) => ({ orderLineId, quantity, unitPrice })),
  });
const pay = (id: string) => b.treasurer.post(`${url}/invoices/${id}/pay`, { sourceAccountId: b.bank, destinationAccountId: b.payables });
const find = async (id: string) => ok(await b.owner.get(url)).invoices.find((i: Line) => i.id === id);

describe('order to payment', () => {
  it('runs the whole way: order, delivery, invoice, approval, payment, ledger', async () => {
    const o = await order();
    ok(
      await deliver(o.id, [
        [o.bags, 10],
        [o.drums, 4],
      ]),
    );
    const i = ok(
      await invoice(o.id, '650.00', [
        [o.bags, 10, '25.00'],
        [o.drums, 4, '100.00'],
      ]),
    );
    expect(i).toMatchObject({ status: 'matched', discrepancies: [] });
    const before = await b.balances();
    const { transactionId } = ok(await pay(i.id));
    ok(await b.act(transactionId, 'approve', b.approver, {}));
    expect(ok(await b.act(transactionId, 'execute', b.treasurer)).state).toBe('SETTLED');
    expect(await find(i.id)).toMatchObject({ paymentState: 'SETTLED', overdue: false });
    const after = await b.balances();
    expect(Number(before.BANK?.ledger) - Number(after.BANK?.ledger)).toBe(650);
    expect(Number(before.PAYABLES?.ledger) - Number(after.PAYABLES?.ledger)).toBe(650);
  });

  it('nobody approves their own order, and nothing arrives against an unapproved one', async () => {
    const { id } = ok(
      await b.owner.post(`${url}/orders`, { supplierId: supplier, number: `PO-${++count}`, currency: 'ZAR', lines: [{ description: 'x', quantity: 1, unitPrice: '1.00' }] }),
    );
    expect((await b.owner.post(`${url}/orders/${id}/decision`, { decision: 'approve' })).code).toBe('APPROVAL_REFUSED');
    expect((await deliver(id, [[id, 1]])).code).toBe('WRONG_STATE');
  });

  it('refuses more goods than were ordered, even in two deliveries at once', async () => {
    const o = await order();
    expect((await deliver(o.id, [[o.bags, 11]])).code).toBe('MORE_THAN_ORDERED');
    const both = await Promise.all([deliver(o.id, [[o.bags, 6]]), deliver(o.id, [[o.bags, 6]])]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 422]);
  });
});

describe('invoices that should not be paid', () => {
  it('are disputed with reasons, cannot be paid, and can match later when the goods arrive', async () => {
    const o = await order();
    ok(await deliver(o.id, [[o.bags, 4]]));
    const i = ok(await invoice(o.id, '250.00', [[o.bags, 10, '25.00']]));
    expect(i.discrepancies.map((d: { code: string }) => d.code)).toEqual(['MORE_THAN_RECEIVED']);
    expect((await pay(i.id)).code).toBe('INVOICE_NOT_MATCHED');
    ok(await deliver(o.id, [[o.bags, 6]]));
    expect(ok(await b.treasurer.post(`${url}/invoices/${i.id}/match`)).status).toBe('matched');
  });

  it('a raised price or a padded total is caught', async () => {
    const o = await order();
    ok(await deliver(o.id, [[o.bags, 10]]));
    expect(ok(await invoice(o.id, '260.00', [[o.bags, 10, '26.00']])).discrepancies[0].code).toBe('PRICE_ABOVE_ORDER');
    expect(ok(await invoice(o.id, '300.00', [[o.bags, 10, '25.00']])).discrepancies[0].code).toBe('TOTAL_MISMATCH');
  });

  it('the same invoice number is refused however it is typed', async () => {
    const o = await order();
    ok(await deliver(o.id, [[o.bags, 10]]));
    ok(await invoice(o.id, '25.00', [[o.bags, 1, '25.00']], 'ACME-7'));
    expect((await invoice(o.id, '25.00', [[o.bags, 1, '25.00']], ' acme-7 ')).code).toBe('DUPLICATE_INVOICE');
  });

  it('two invoices sent at once cannot both claim the same goods', async () => {
    const o = await order();
    ok(await deliver(o.id, [[o.bags, 10]]));
    const both = await Promise.all([invoice(o.id, '250.00', [[o.bags, 10, '25.00']]), invoice(o.id, '250.00', [[o.bags, 10, '25.00']])]);
    expect(both.map((r) => ok(r).status).sort()).toEqual(['disputed', 'matched']);
  });

  it('paying twice at once creates one payment; a rejected one can be proposed again', async () => {
    const o = await order();
    ok(await deliver(o.id, [[o.bags, 10]]));
    const { id } = ok(await invoice(o.id, '250.00', [[o.bags, 10, '25.00']]));
    const made = (await Promise.all([pay(id), pay(id), pay(id)])).filter((r) => r.status === 201).map((r) => r.body.transactionId);
    expect(new Set(made).size).toBe(1);
    expect((await pay(id)).code).toBe('ALREADY_IN_PAYMENT');
    ok(await b.act(made[0], 'reject', b.approver, { reason: 'Wrong account' }));
    const again = ok(await pay(id));
    expect(again.transactionId).not.toBe(made[0]);
    expect((await find(id)).transactionId).toBe(again.transactionId);
  });
});
