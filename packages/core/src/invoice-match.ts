/**
 * Three-way matching: an invoice may be paid only for goods that were ordered
 * and received, at no more than the agreed price. Pure and exact: quantities
 * are whole units and prices are minor units.
 */
export interface OrderedLine {
  readonly id: string;
  readonly ordered: bigint;
  readonly received: bigint;
  /** Already claimed by this order's other, still valid invoices. */
  readonly invoicedElsewhere: bigint;
  readonly unitPrice: bigint;
}

export interface InvoicedLine {
  readonly orderLineId: string;
  readonly quantity: bigint;
  readonly unitPrice: bigint;
}

export type DiscrepancyCode =
  | 'NO_LINES'
  | 'UNKNOWN_LINE'
  | 'DUPLICATE_LINE'
  | 'INVALID_QUANTITY'
  | 'PRICE_ABOVE_ORDER'
  | 'MORE_THAN_RECEIVED'
  | 'TOTAL_MISMATCH'
  | 'CURRENCY_MISMATCH';

export interface Discrepancy {
  readonly code: DiscrepancyCode;
  readonly orderLineId: string | null;
  readonly explanation: string;
}

export function invoiceLinesTotal(lines: readonly InvoicedLine[]): bigint {
  return lines.reduce((sum, l) => sum + l.quantity * l.unitPrice, 0n);
}

/** An empty result means the invoice matches. */
export function matchInvoice(input: {
  readonly orderCurrency: string;
  readonly invoiceCurrency: string;
  readonly orderLines: readonly OrderedLine[];
  readonly invoiceLines: readonly InvoicedLine[];
  readonly statedTotal: bigint;
}): Discrepancy[] {
  const found: Discrepancy[] = [];
  const add = (code: DiscrepancyCode, orderLineId: string | null, explanation: string) => found.push({ code, orderLineId, explanation });
  if (input.orderCurrency !== input.invoiceCurrency) add('CURRENCY_MISMATCH', null, `The order is in ${input.orderCurrency} but the invoice is in ${input.invoiceCurrency}.`);
  if (input.invoiceLines.length === 0) add('NO_LINES', null, 'The invoice has no lines.');

  const byId = new Map(input.orderLines.map((l) => [l.id, l]));
  const seen = new Set<string>();
  for (const line of input.invoiceLines) {
    const order = byId.get(line.orderLineId);
    if (!order) {
      add('UNKNOWN_LINE', line.orderLineId, 'This line is not on the purchase order.');
      continue;
    }
    if (seen.has(line.orderLineId)) add('DUPLICATE_LINE', line.orderLineId, 'This order line appears twice on the invoice.');
    seen.add(line.orderLineId);
    if (line.quantity <= 0n) add('INVALID_QUANTITY', line.orderLineId, 'Quantity must be at least 1.');
    if (line.unitPrice > order.unitPrice) add('PRICE_ABOVE_ORDER', line.orderLineId, 'The unit price is higher than the agreed price.');
    const payable = order.received - order.invoicedElsewhere;
    if (line.quantity > payable) {
      add('MORE_THAN_RECEIVED', line.orderLineId, `Invoiced ${line.quantity}, but only ${payable < 0n ? 0n : payable} received and not yet invoiced.`);
    }
  }
  if (invoiceLinesTotal(input.invoiceLines) !== input.statedTotal) add('TOTAL_MISMATCH', null, 'The lines do not add up to the invoice total.');
  return found;
}
