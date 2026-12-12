import { type Discrepancy, getCurrency, matchInvoice, money, parseMoney, type TransactionState, toDTO } from '@solven/core';
import { audit, type RequestMeta } from './audit.js';
import type { Session } from './auth/service.js';
import { type Tx, violatedConstraint } from './db.js';
import { AppError, notFound } from './errors.js';
import { type AccessDeps, inOrganisation } from './organisations/access.js';
import type { PaymentService } from './payments/service.js';

interface OrderRow {
  id: string;
  supplier_id: string;
  currency: string;
  status: 'draft' | 'approved' | 'cancelled';
  created_by: string;
  number: string;
}
interface LineRow {
  id: string;
  line_no: number;
  description: string;
  quantity: string;
  unit_price: string;
  received: string;
  invoiced: string;
}

/** Order → delivery → invoice → payment. An invoice is payable only when all three agree. */
export class SupplyService {
  readonly #deps: AccessDeps;
  readonly #payments: PaymentService;

  constructor(deps: AccessDeps, payments: PaymentService) {
    this.#deps = deps;
    this.#payments = payments;
  }

  async createOrder(
    session: Session,
    orgId: string,
    o: { supplierId: string; number: string; currency: string; expectedOn?: string | undefined; lines: { description: string; quantity: number; unitPrice: string }[] },
    meta: RequestMeta,
  ): Promise<{ id: string }> {
    getCurrency(o.currency);
    const prices = o.lines.map((l) => parseMoney(l.unitPrice, o.currency).amount);
    if (prices.some((p) => p < 0n)) throw new AppError(422, 'INVALID_PRICE', 'Prices cannot be negative.');
    try {
      return await inOrganisation(this.#deps, session, orgId, 'supply:manage', async (tx) => {
        const supplier = await tx.query<{ currency: string }>(`select currency from beneficiaries where org_id = $1 and id = $2 and status = 'active'`, [orgId, o.supplierId]);
        if (!supplier.rows[0]) throw notFound('Supplier');
        if (supplier.rows[0].currency !== o.currency) throw new AppError(422, 'CURRENCY_MISMATCH', `This supplier is paid in ${supplier.rows[0].currency}.`);
        const { rows } = await tx.query<{ id: string }>(
          'insert into purchase_orders (org_id, supplier_id, number, currency, expected_on, created_by) values ($1, $2, $3, $4, $5, $6) returning id',
          [orgId, o.supplierId, o.number.trim(), o.currency, o.expectedOn ?? null, session.userId],
        );
        const { id } = rows[0] as { id: string };
        for (const [i, l] of o.lines.entries()) {
          await tx.query('insert into purchase_order_lines (org_id, order_id, line_no, description, quantity, unit_price) values ($1, $2, $3, $4, $5, $6)', [
            orgId,
            id,
            i + 1,
            l.description.trim(),
            l.quantity,
            String(prices[i]),
          ]);
        }
        await audit(tx, meta, { orgId, userId: session.userId, action: 'supply.order_created', targetType: 'purchase_order', targetId: id, detail: { number: o.number.trim() } });
        return { id };
      });
    } catch (err) {
      if (violatedConstraint(err) === 'purchase_orders_org_id_number_key') throw new AppError(409, 'NUMBER_IN_USE', 'Another purchase order already has this number.');
      throw err;
    }
  }

  async decideOrder(session: Session, orgId: string, id: string, decision: 'approve' | 'cancel', meta: RequestMeta): Promise<void> {
    await inOrganisation(this.#deps, session, orgId, 'supply:approve', async (tx) => {
      const order = await this.#order(tx, orgId, id);
      if (order.status !== 'draft') throw new AppError(409, 'WRONG_STATE', 'Only a draft order can be approved or cancelled.');
      if (decision === 'approve') {
        if (order.created_by === session.userId) throw new AppError(409, 'APPROVAL_REFUSED', 'Someone else must approve an order you created.');
        await tx.query(`update purchase_orders set status = 'approved', approved_by = $3, approved_at = now() where org_id = $1 and id = $2`, [orgId, id, session.userId]);
      } else {
        await tx.query(`update purchase_orders set status = 'cancelled' where org_id = $1 and id = $2`, [orgId, id]);
      }
      await audit(tx, meta, {
        orgId,
        userId: session.userId,
        action: decision === 'approve' ? 'supply.order_approved' : 'supply.order_cancelled',
        targetType: 'purchase_order',
        targetId: id,
      });
    });
  }

  async recordDelivery(
    session: Session,
    orgId: string,
    orderId: string,
    d: { note?: string | undefined; lines: { orderLineId: string; quantity: number }[] },
    meta: RequestMeta,
  ): Promise<{ id: string }> {
    return inOrganisation(this.#deps, session, orgId, 'supply:manage', async (tx) => {
      const order = await this.#order(tx, orgId, orderId);
      if (order.status !== 'approved') throw new AppError(409, 'WRONG_STATE', 'Goods can only be received against an approved order.');
      const lines = new Map((await this.#lines(tx, orderId, null)).map((l) => [l.id, l]));
      if (new Set(d.lines.map((l) => l.orderLineId)).size !== d.lines.length) throw new AppError(422, 'DUPLICATE_LINE', 'List each order line once.');
      const { rows } = await tx.query<{ id: string }>('insert into deliveries (org_id, order_id, note, received_by) values ($1, $2, $3, $4) returning id', [
        orgId,
        orderId,
        d.note?.trim() || null,
        session.userId,
      ]);
      const { id } = rows[0] as { id: string };
      for (const l of d.lines) {
        const line = lines.get(l.orderLineId);
        if (!line) throw notFound('Order line');
        if (BigInt(line.received) + BigInt(l.quantity) > BigInt(line.quantity))
          throw new AppError(422, 'MORE_THAN_ORDERED', `"${line.description}": only ${BigInt(line.quantity) - BigInt(line.received)} still to come.`);
        await tx.query('insert into delivery_lines (org_id, delivery_id, order_line_id, quantity) values ($1, $2, $3, $4)', [orgId, id, l.orderLineId, l.quantity]);
      }
      await audit(tx, meta, { orgId, userId: session.userId, action: 'supply.delivery_recorded', targetType: 'purchase_order', targetId: orderId, detail: { deliveryId: id } });
      return { id };
    });
  }

  /** Record an invoice and match it at once. A mismatch is kept as "disputed" with the reasons. */
  async addInvoice(
    session: Session,
    orgId: string,
    orderId: string,
    v: { number: string; currency: string; total: string; dueOn?: string | undefined; lines: { orderLineId: string; quantity: number; unitPrice: string }[] },
    meta: RequestMeta,
  ) {
    const total = parseMoney(v.total, v.currency).amount;
    if (total <= 0n) throw new AppError(422, 'INVALID_TOTAL', 'The invoice total must be above zero.');
    const lines = v.lines.map((l) => ({ orderLineId: l.orderLineId, quantity: BigInt(l.quantity), unitPrice: parseMoney(l.unitPrice, v.currency).amount }));
    if (new Set(lines.map((l) => l.orderLineId)).size !== lines.length) throw new AppError(422, 'DUPLICATE_LINE', 'List each order line once.');
    if (lines.some((l) => l.unitPrice < 0n)) throw new AppError(422, 'INVALID_PRICE', 'Prices cannot be negative.');
    try {
      return await inOrganisation(this.#deps, session, orgId, 'supply:manage', async (tx) => {
        const order = await this.#order(tx, orgId, orderId);
        if (order.status !== 'approved') throw new AppError(409, 'WRONG_STATE', 'Invoices can only be recorded against an approved order.');
        const known = await this.#lines(tx, orderId, null);
        if (lines.some((l) => !known.some((k) => k.id === l.orderLineId))) throw notFound('Order line');
        const { rows } = await tx.query<{ id: string }>(
          `insert into invoices (org_id, supplier_id, order_id, number, currency, total, due_on, status, created_by) values ($1, $2, $3, $4, $5, $6, $7, 'disputed', $8) returning id`,
          [orgId, order.supplier_id, orderId, v.number.trim(), v.currency, total.toString(), v.dueOn ?? null, session.userId],
        );
        const { id } = rows[0] as { id: string };
        for (const l of lines)
          await tx.query('insert into invoice_lines (org_id, invoice_id, order_line_id, quantity, unit_price) values ($1, $2, $3, $4, $5)', [
            orgId,
            id,
            l.orderLineId,
            l.quantity.toString(),
            l.unitPrice.toString(),
          ]);
        const discrepancies = await this.#match(tx, order, id);
        await audit(tx, meta, {
          orgId,
          userId: session.userId,
          action: 'supply.invoice_recorded',
          targetType: 'invoice',
          targetId: id,
          detail: { number: v.number.trim(), matched: discrepancies.length === 0 },
        });
        return { id, status: discrepancies.length ? ('disputed' as const) : ('matched' as const), discrepancies };
      });
    } catch (err) {
      if (violatedConstraint(err) === 'invoices_no_duplicates') throw new AppError(409, 'DUPLICATE_INVOICE', 'This supplier already has an invoice with that number.');
      throw err;
    }
  }

  /** Match a disputed invoice again, for example after the rest of the goods arrive. */
  async rematch(session: Session, orgId: string, invoiceId: string) {
    return inOrganisation(this.#deps, session, orgId, 'supply:manage', async (tx) => {
      const invoice = await this.#invoice(tx, orgId, invoiceId);
      if (invoice.status !== 'disputed') throw new AppError(409, 'WRONG_STATE', 'Only a disputed invoice can be matched again.');
      const discrepancies = await this.#match(tx, await this.#order(tx, orgId, invoice.order_id), invoiceId);
      return { status: discrepancies.length ? ('disputed' as const) : ('matched' as const), discrepancies };
    });
  }

  async cancelInvoice(session: Session, orgId: string, invoiceId: string, meta: RequestMeta): Promise<void> {
    await inOrganisation(this.#deps, session, orgId, 'supply:manage', async (tx) => {
      const invoice = await this.#invoice(tx, orgId, invoiceId);
      if (invoice.transaction_id) throw new AppError(409, 'WRONG_STATE', 'A payment has already been proposed for this invoice.');
      await tx.query(`update invoices set status = 'cancelled' where id = $1`, [invoiceId]);
      await audit(tx, meta, { orgId, userId: session.userId, action: 'supply.invoice_cancelled', targetType: 'invoice', targetId: invoiceId });
    });
  }

  /**
   * Turn a matched invoice into a payment proposal, which then follows every
   * normal rule. The key is derived from the invoice, so one invoice can never
   * have two payments open. A new one is possible only after the last one ended
   * without any money moving.
   */
  async pay(
    session: Session,
    orgId: string,
    invoiceId: string,
    accounts: { sourceAccountId: string; destinationAccountId: string; feeLimit?: string | undefined },
    meta: RequestMeta,
  ): Promise<{ transactionId: string; state: TransactionState }> {
    const invoice = await inOrganisation(this.#deps, session, orgId, 'transactions:propose', async (tx) => {
      const row = await this.#invoice(tx, orgId, invoiceId);
      if (row.status !== 'matched') throw new AppError(409, 'INVOICE_NOT_MATCHED', 'Only an invoice that matches its order and deliveries can be paid.');
      if (row.payment_state && !['REJECTED', 'BLOCKED', 'CANCELLED', 'FAILED'].includes(row.payment_state))
        throw new AppError(409, 'ALREADY_IN_PAYMENT', 'This invoice already has a payment.');
      return row;
    });
    const key = invoice.transaction_id ? `invoice:${invoiceId}:after:${invoice.transaction_id}` : `invoice:${invoiceId}`;
    const amount = toDTO(money(BigInt(invoice.total), invoice.currency)).amount;
    const t = await this.#payments.propose(
      session,
      orgId,
      { kind: 'external_payment', ...accounts, beneficiaryId: invoice.supplier_id, amount, currency: invoice.currency, reference: `Invoice ${invoice.number}`.slice(0, 140) },
      key,
      meta,
    );
    await inOrganisation(this.#deps, session, orgId, 'transactions:propose', async (tx) => {
      await tx.query('update invoices set transaction_id = $3 where org_id = $1 and id = $2 and transaction_id is not distinct from $4', [
        orgId,
        invoiceId,
        t.id,
        invoice.transaction_id,
      ]);
    });
    return { transactionId: t.id, state: t.state };
  }

  async overview(session: Session, orgId: string) {
    return inOrganisation(this.#deps, session, orgId, 'supply:read', async (tx) => {
      const orders = await tx.query<OrderRow & { supplier: string; expected_on: string | null; created_at: Date; created_by_name: string; approved_by_name: string | null }>(
        `select o.id, o.supplier_id, o.number, o.currency, o.status, o.created_by, o.expected_on::text, o.created_at, b.name as supplier, c.display_name as created_by_name, a.display_name as approved_by_name
         from purchase_orders o join beneficiaries b on b.id = o.supplier_id join users c on c.id = o.created_by left join users a on a.id = o.approved_by where o.org_id = $1 order by o.created_at desc limit 200`,
        [orgId],
      );
      const today = new Date().toISOString().slice(0, 10);
      const orderViews = [];
      for (const o of orders.rows) {
        const lines = await this.#lines(tx, o.id, null);
        const view = (v: bigint) => toDTO(money(v, o.currency));
        const complete = lines.every((l) => BigInt(l.received) >= BigInt(l.quantity));
        orderViews.push({
          id: o.id,
          number: o.number,
          supplier: o.supplier,
          currency: o.currency,
          status: o.status,
          expectedOn: o.expected_on,
          createdBy: o.created_by_name,
          approvedBy: o.approved_by_name,
          createdAt: o.created_at.toISOString(),
          delivery: complete ? ('complete' as const) : lines.some((l) => l.received !== '0') ? ('partial' as const) : ('none' as const),
          late: o.status === 'approved' && !complete && o.expected_on !== null && o.expected_on < today,
          total: view(lines.reduce((s, l) => s + BigInt(l.quantity) * BigInt(l.unit_price), 0n)),
          lines: lines.map((l) => ({
            id: l.id,
            description: l.description,
            quantity: Number(l.quantity),
            unitPrice: view(BigInt(l.unit_price)),
            received: Number(l.received),
            invoiced: Number(l.invoiced),
          })),
        });
      }
      const invoices = await tx.query<{
        id: string;
        number: string;
        supplier: string;
        order_number: string;
        currency: string;
        total: string;
        due_on: string | null;
        status: 'matched' | 'disputed' | 'cancelled';
        discrepancies: Discrepancy[];
        transaction_id: string | null;
        payment_state: TransactionState | null;
        created_at: Date;
      }>(
        `select i.id, i.number, b.name as supplier, o.number as order_number, i.currency, i.total::text, i.due_on::text, i.status, i.discrepancies, i.transaction_id, t.state as payment_state, i.created_at
         from invoices i join beneficiaries b on b.id = i.supplier_id join purchase_orders o on o.id = i.order_id left join transactions t on t.id = i.transaction_id where i.org_id = $1 order by i.created_at desc limit 200`,
        [orgId],
      );
      return {
        orders: orderViews,
        invoices: invoices.rows.map((i) => ({
          id: i.id,
          number: i.number,
          supplier: i.supplier,
          orderNumber: i.order_number,
          total: toDTO(money(BigInt(i.total), i.currency)),
          dueOn: i.due_on,
          status: i.status,
          discrepancies: i.discrepancies.map((d) => ({ code: d.code, explanation: d.explanation })),
          transactionId: i.transaction_id,
          paymentState: i.payment_state,
          overdue: i.status !== 'cancelled' && i.payment_state !== 'SETTLED' && i.due_on !== null && i.due_on < today,
          createdAt: i.created_at.toISOString(),
        })),
      };
    });
  }

  // Holding the order's lock means two invoices can never both claim the same goods.
  async #order(tx: Tx, orgId: string, id: string): Promise<OrderRow> {
    const { rows } = await tx.query<OrderRow>('select id, supplier_id, currency, status, created_by, number from purchase_orders where org_id = $1 and id = $2 for update', [
      orgId,
      id,
    ]);
    if (!rows[0]) throw notFound('Purchase order');
    return rows[0];
  }

  async #lines(tx: Tx, orderId: string, exceptInvoice: string | null): Promise<LineRow[]> {
    const { rows } = await tx.query<LineRow>(
      `select l.id, l.line_no, l.description, l.quantity::text, l.unit_price::text,
              (select coalesce(sum(d.quantity), 0)::text from delivery_lines d where d.order_line_id = l.id) as received,
              (select coalesce(sum(v.quantity), 0)::text from invoice_lines v join invoices i on i.id = v.invoice_id where v.order_line_id = l.id and i.status = 'matched' and i.id is distinct from $2) as invoiced
       from purchase_order_lines l where l.order_id = $1 order by l.line_no`,
      [orderId, exceptInvoice],
    );
    return rows;
  }

  async #invoice(tx: Tx, orgId: string, id: string) {
    const { rows } = await tx.query<{
      id: string;
      order_id: string;
      supplier_id: string;
      number: string;
      currency: string;
      total: string;
      status: string;
      transaction_id: string | null;
      payment_state: string | null;
    }>(
      'select i.id, i.order_id, i.supplier_id, i.number, i.currency, i.total::text, i.status, i.transaction_id, (select state from transactions t where t.id = i.transaction_id) as payment_state from invoices i where i.org_id = $1 and i.id = $2 for update',
      [orgId, id],
    );
    if (!rows[0]) throw notFound('Invoice');
    return rows[0];
  }

  async #match(tx: Tx, order: OrderRow, invoiceId: string): Promise<Discrepancy[]> {
    const { rows } = await tx.query<{ currency: string; total: string }>('select currency, total::text from invoices where id = $1', [invoiceId]);
    const invoice = rows[0] as { currency: string; total: string };
    const claimed = await tx.query<{ order_line_id: string; quantity: string; unit_price: string }>(
      'select order_line_id, quantity::text, unit_price::text from invoice_lines where invoice_id = $1',
      [invoiceId],
    );
    const found = matchInvoice({
      orderCurrency: order.currency,
      invoiceCurrency: invoice.currency,
      statedTotal: BigInt(invoice.total),
      orderLines: (await this.#lines(tx, order.id, invoiceId)).map((l) => ({
        id: l.id,
        ordered: BigInt(l.quantity),
        received: BigInt(l.received),
        invoicedElsewhere: BigInt(l.invoiced),
        unitPrice: BigInt(l.unit_price),
      })),
      invoiceLines: claimed.rows.map((l) => ({ orderLineId: l.order_line_id, quantity: BigInt(l.quantity), unitPrice: BigInt(l.unit_price) })),
    });
    await tx.query('update invoices set status = $2, discrepancies = $3 where id = $1', [invoiceId, found.length ? 'disputed' : 'matched', JSON.stringify(found)]);
    return found;
  }
}
