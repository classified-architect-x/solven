import { useState } from 'react';
import { type Account, call, type Invoice, type Order, type Recipient } from '../api';
import { Amount, Badge, Dialog, Field, Form, Loaded, Page, Panel, plain, Select, Tag, useApp, useLoad } from '../ui';
import { FeeLimit } from './transactions';

const DELIVERY: Record<string, [string, string]> = { none: ['Nothing received', ''], partial: ['Partly received', 'warn'], complete: ['All received', 'good'] };
const ENDED = ['REJECTED', 'BLOCKED', 'CANCELLED', 'FAILED'];

export function Supply() {
  const { url } = useApp();
  const data = useLoad<{ orders: Order[]; invoices: Invoice[] }>(`${url}/supply`);
  const [creating, setCreating] = useState(false);
  const [order, setOrder] = useState('');
  const [invoice, setInvoice] = useState('');
  const chosenOrder = data.data?.orders.find((o) => o.id === order);
  const chosenInvoice = data.data?.invoices.find((i) => i.id === invoice);
  return (
    <Page
      title="Supply chain"
      actions={
        <button type="button" className="primary" onClick={() => setCreating(true)}>
          New purchase order
        </button>
      }
    >
      <p className="muted">An invoice can be paid only when it matches what was ordered and what arrived.</p>
      <Panel title="Purchase orders" flush>
        <Loaded from={data} isEmpty={(d) => d.orders.length === 0} empty="No purchase orders yet.">
          {(d) => (
            <table>
              <thead>
                <tr>
                  <th>Order</th>
                  <th>Supplier</th>
                  <th>Status</th>
                  <th>Delivery</th>
                  <th>Expected</th>
                  <th className="num">Total</th>
                </tr>
              </thead>
              <tbody>
                {d.orders.map((o) => (
                  <tr key={o.id} className="link" onClick={() => setOrder(o.id)}>
                    <td>
                      <button type="button" className="plain">
                        {o.number}
                      </button>
                    </td>
                    <td>{o.supplier}</td>
                    <td>
                      <Badge state={o.status} />
                    </td>
                    <td>
                      <Tag tone={DELIVERY[o.delivery]?.[1]}>{DELIVERY[o.delivery]?.[0]}</Tag> {o.late && <Tag tone="bad">Late</Tag>}
                    </td>
                    <td className="muted">{o.expectedOn ?? '–'}</td>
                    <td className="num">
                      <Amount value={o.total} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Loaded>
      </Panel>
      <Panel title="Invoices" flush>
        <Loaded from={data} isEmpty={(d) => d.invoices.length === 0} empty="No invoices yet. Open an approved order to record one.">
          {(d) => (
            <table>
              <thead>
                <tr>
                  <th>Invoice</th>
                  <th>Supplier</th>
                  <th>Order</th>
                  <th>Matching</th>
                  <th>Payment</th>
                  <th>Due</th>
                  <th className="num">Total</th>
                </tr>
              </thead>
              <tbody>
                {d.invoices.map((i) => (
                  <tr key={i.id} className="link" onClick={() => setInvoice(i.id)}>
                    <td>
                      <button type="button" className="plain">
                        {i.number}
                      </button>
                    </td>
                    <td>{i.supplier}</td>
                    <td>{i.orderNumber}</td>
                    <td>
                      <Badge state={i.status} />
                    </td>
                    <td>{i.paymentState ? <Badge state={i.paymentState} /> : <span className="muted">None</span>}</td>
                    <td className="muted">
                      {i.dueOn ?? '–'} {i.overdue && <Tag tone="bad">Overdue</Tag>}
                    </td>
                    <td className="num">
                      <Amount value={i.total} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Loaded>
      </Panel>
      {creating && (
        <NewOrder
          onClose={() => setCreating(false)}
          onDone={async () => {
            setCreating(false);
            await data.reload();
          }}
        />
      )}
      {chosenOrder && <OrderDialog order={chosenOrder} onClose={() => setOrder('')} reload={data.reload} />}
      {chosenInvoice && <InvoiceDialog invoice={chosenInvoice} onClose={() => setInvoice('')} reload={data.reload} />}
    </Page>
  );
}

function NewOrder({ onClose, onDone }: { onClose: () => void; onDone: () => Promise<void> }) {
  const { url } = useApp();
  const recipients = useLoad<{ recipients: Recipient[] }>(`${url}/recipients`);
  const [rows, setRows] = useState([0]);
  const suppliers = (recipients.data?.recipients ?? []).filter((r) => r.status === 'active');
  return (
    <Dialog title="New purchase order" wide onClose={onClose}>
      {!recipients.data ? (
        <p className={recipients.error ? 'error' : 'muted'}>{recipients.error ?? 'Loading…'}</p>
      ) : suppliers.length === 0 ? (
        <p className="muted">
          Add the supplier under <a href="#/recipients">Recipients</a> first.
        </p>
      ) : (
        <Form
          label="Save draft"
          submit={async (v) => {
            const currency = suppliers.find((s) => s.id === v.supplier)?.currency;
            const lines = rows.map((r) => ({ description: v[`d${r}`], quantity: Number(v[`q${r}`]), unitPrice: plain(v[`p${r}`]) }));
            await call('POST', `${url}/supply/orders`, { supplierId: v.supplier, number: v.number, currency, ...(v.expected ? { expectedOn: v.expected } : {}), lines });
            await onDone();
          }}
        >
          <div className="fields">
            <Select label="Supplier" name="supplier" options={suppliers.map((s) => [s.id, `${s.name} (${s.currency})`])} />
            <Field label="Order number" name="number" maxLength={40} />
            <Field label="Expected by" name="expected" type="date" required={false} />
          </div>
          {rows.map((r) => (
            <div className="fields" key={r}>
              <Field label="Item" name={`d${r}`} maxLength={200} />
              <Field label="Quantity" name={`q${r}`} type="number" min={1} step={1} />
              <Field label="Unit price" name={`p${r}`} inputMode="decimal" />
            </div>
          ))}
          <div>
            <button type="button" onClick={() => setRows([...rows, (rows.at(-1) ?? 0) + 1])}>
              Add another item
            </button>
          </div>
        </Form>
      )}
    </Dialog>
  );
}

function OrderDialog({ order, onClose, reload }: { order: Order; onClose: () => void; reload: () => Promise<void> }) {
  const { url } = useApp();
  const [mode, setMode] = useState<'' | 'deliver' | 'invoice'>('');
  const base = `${url}/supply/orders/${order.id}`;
  const decide = (decision: string) => async () => {
    await call('POST', `${base}/decision`, { decision });
    await reload();
  };
  const filled = (v: Record<string, string>) => order.lines.filter((l) => Number(v[`q${l.id}`]) > 0);
  return (
    <Dialog title={`Order ${order.number}`} wide onClose={onClose}>
      <div className="row">
        <Badge state={order.status} />
        <span className="muted">
          {order.supplier} · created by {order.createdBy}
          {order.approvedBy ? ` · approved by ${order.approvedBy}` : ''}
        </span>
      </div>
      <div className="scroll">
        <table>
          <thead>
            <tr>
              <th>Item</th>
              <th className="num">Unit price</th>
              <th className="num">Ordered</th>
              <th className="num">Received</th>
              <th className="num">Invoiced</th>
            </tr>
          </thead>
          <tbody>
            {order.lines.map((l) => (
              <tr key={l.id}>
                <td>{l.description}</td>
                <td className="num">
                  <Amount value={l.unitPrice} />
                </td>
                <td className="num">{l.quantity}</td>
                <td className="num">{l.received}</td>
                <td className="num">{l.invoiced}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {order.status === 'draft' && (
        <div className="row">
          <Form label="Approve order" submit={decide('approve')} />
          <Form label="Cancel order" tone="danger" submit={decide('cancel')} />
        </div>
      )}
      {order.status === 'approved' && !mode && (
        <div className="row">
          <button type="button" className="primary" onClick={() => setMode('deliver')} disabled={order.delivery === 'complete'}>
            Record a delivery
          </button>
          <button type="button" onClick={() => setMode('invoice')}>
            Record an invoice
          </button>
        </div>
      )}
      {mode === 'deliver' && (
        <Form
          label="Save delivery"
          submit={async (v) => {
            await call('POST', `${base}/deliveries`, { lines: filled(v).map((l) => ({ orderLineId: l.id, quantity: Number(v[`q${l.id}`]) })) });
            setMode('');
            await reload();
          }}
        >
          <h2>What arrived?</h2>
          <div className="fields">
            {order.lines
              .filter((l) => l.received < l.quantity)
              .map((l) => (
                <Field
                  key={l.id}
                  label={l.description}
                  name={`q${l.id}`}
                  type="number"
                  min={0}
                  max={l.quantity - l.received}
                  step={1}
                  defaultValue={0}
                  hint={`${l.quantity - l.received} still to come`}
                />
              ))}
          </div>
        </Form>
      )}
      {mode === 'invoice' && (
        <Form
          label="Save and match"
          submit={async (v) => {
            const lines = filled(v).map((l) => ({ orderLineId: l.id, quantity: Number(v[`q${l.id}`]), unitPrice: plain(v[`p${l.id}`]) }));
            await call('POST', `${base}/invoices`, { number: v.number, currency: order.currency, total: plain(v.total), ...(v.due ? { dueOn: v.due } : {}), lines });
            await reload();
            onClose();
          }}
        >
          <h2>Copy these from the supplier’s invoice</h2>
          <div className="fields">
            <Field label="Invoice number" name="number" maxLength={60} />
            <Field label="Total" name="total" inputMode="decimal" />
            <Field label="Due date" name="due" type="date" required={false} />
          </div>
          {order.lines.map((l) => (
            <div className="fields" key={l.id}>
              <Field label={`${l.description}: quantity`} name={`q${l.id}`} type="number" min={0} step={1} defaultValue={0} />
              <Field label="Unit price" name={`p${l.id}`} inputMode="decimal" defaultValue={l.unitPrice.amount} />
            </div>
          ))}
        </Form>
      )}
    </Dialog>
  );
}

function InvoiceDialog({ invoice, onClose, reload }: { invoice: Invoice; onClose: () => void; reload: () => Promise<void> }) {
  const { url } = useApp();
  const accounts = useLoad<{ accounts: Account[] }>(`${url}/accounts`);
  const base = `${url}/supply/invoices/${invoice.id}`;
  const usable = (accounts.data?.accounts ?? []).filter((a) => a.status === 'active' && a.currency === invoice.total.currency);
  const payable = invoice.status === 'matched' && (!invoice.paymentState || ENDED.includes(invoice.paymentState));
  return (
    <Dialog title={`Invoice ${invoice.number}`} onClose={onClose}>
      <div className="spread">
        <Amount value={invoice.total} />
        <div className="row">
          <Badge state={invoice.status} />
          {invoice.paymentState && <Badge state={invoice.paymentState} />}
        </div>
      </div>
      <p className="muted">
        {invoice.supplier} · order {invoice.orderNumber}
      </p>
      {invoice.discrepancies.length > 0 && (
        <ul className="plain">
          {invoice.discrepancies.map((d) => (
            <li key={d.code + d.explanation} className="strip bad">
              {d.explanation}
            </li>
          ))}
        </ul>
      )}
      {invoice.status === 'disputed' && (
        <div className="row">
          <Form
            label="Match again"
            submit={async () => {
              await call('POST', `${base}/match`);
              await reload();
            }}
          />
          <Form
            label="Cancel invoice"
            tone="danger"
            submit={async () => {
              await call('POST', `${base}/cancel`);
              await reload();
              onClose();
            }}
          />
        </div>
      )}
      {payable && (
        <Form
          label="Propose payment"
          submit={async (v) => {
            await call('POST', `${base}/pay`, { sourceAccountId: v.source, destinationAccountId: v.against, ...(v.feeLimit ? { feeLimit: plain(v.feeLimit) } : {}) });
            await reload();
          }}
        >
          <Select label="Pay from" name="source" options={usable.filter((a) => a.type === 'ASSET').map((a) => [a.id, `${a.name} (${a.available.amount} available)`])} />
          <Select label="Record it against" name="against" options={usable.filter((a) => a.type === 'LIABILITY' || a.type === 'EXPENSE').map((a) => [a.id, a.name])} />
          {invoice.total.currency === 'TBTC' && <FeeLimit />}
        </Form>
      )}
      {invoice.transactionId && <a href="#/transactions">Open payments</a>}
    </Dialog>
  );
}
