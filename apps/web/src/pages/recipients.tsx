import { useState } from 'react';
import { call, type Money, type Recipient } from '../api';
import { Amount, Badge, CURRENCIES, Dialog, Field, Form, isBitcoin, Loaded, Page, Panel, plain, Select, useApp, useLoad, when } from '../ui';

interface Limit {
  currency: string;
  perTransactionMax: Money;
  dailyMax: Money;
  autoApproveMax: Money;
  dualApprovalMin: Money;
  setBy: string;
  setAt: string;
}

/** Capitals matter in some Bitcoin addresses, so those are never changed. */
const account = (currency: string | undefined, text: string | undefined) => (isBitcoin(currency) ? plain(text) : plain(text).toUpperCase());

export function Recipients() {
  const { url } = useApp();
  const recipients = useLoad<{ recipients: Recipient[] }>(`${url}/recipients`);
  const limits = useLoad<{ limits: Limit[] }>(`${url}/limits`);
  const [open, setOpen] = useState<'' | 'add' | 'limits'>('');
  const [changing, setChanging] = useState<Recipient>();
  const done = async () => {
    setOpen('');
    setChanging(undefined);
    await Promise.all([recipients.reload(), limits.reload()]);
  };
  return (
    <Page
      title="Recipients and limits"
      actions={
        <>
          <button type="button" onClick={() => setOpen('limits')}>
            Set limits
          </button>
          <button type="button" className="primary" onClick={() => setOpen('add')}>
            Add a recipient
          </button>
        </>
      }
    >
      <Panel title="Payment limits" flush>
        <Loaded from={limits} isEmpty={(d) => d.limits.length === 0} empty="No limits are set, so every payment is blocked. Set limits for each currency you use.">
          {(d) => (
            <table>
              <thead>
                <tr>
                  <th>Currency</th>
                  <th className="num">Largest single payment</th>
                  <th className="num">Most per day</th>
                  <th className="num">No approval up to</th>
                  <th className="num">Two approvals from</th>
                  <th>Set by</th>
                </tr>
              </thead>
              <tbody>
                {d.limits.map((l) => (
                  <tr key={l.currency}>
                    <td>{l.currency}</td>
                    <td className="num">
                      <Amount value={l.perTransactionMax} />
                    </td>
                    <td className="num">
                      <Amount value={l.dailyMax} />
                    </td>
                    <td className="num">
                      <Amount value={l.autoApproveMax} />
                    </td>
                    <td className="num">
                      <Amount value={l.dualApprovalMin} />
                    </td>
                    <td className="muted small">
                      {l.setBy}
                      <br />
                      {when(l.setAt)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Loaded>
      </Panel>
      <Panel title="Recipients and suppliers" flush>
        <Loaded from={recipients} isEmpty={(d) => d.recipients.length === 0} empty="No recipients yet.">
          {(d) => (
            <table>
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Country</th>
                  <th>Account</th>
                  <th>Status</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {d.recipients.map((r) => (
                  <tr key={r.id}>
                    <td>{r.name}</td>
                    <td>{r.country}</td>
                    <td className="mono">
                      {r.accountHint} {r.currency}
                      {r.detailsChangedAt && <div className="small muted">changed {when(r.detailsChangedAt)}</div>}
                    </td>
                    <td>
                      <Badge state={r.status} />
                    </td>
                    <td>
                      <button type="button" className="plain" onClick={() => setChanging(r)}>
                        Change
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Loaded>
      </Panel>
      {open === 'add' && (
        <Dialog title="Add a recipient" onClose={() => setOpen('')}>
          <Form
            label="Add recipient"
            submit={async (v) => {
              await call('POST', `${url}/recipients`, {
                name: v.name,
                country: (v.country ?? '').toUpperCase(),
                currency: v.currency,
                accountNumber: account(v.currency, v.account),
              });
              await done();
            }}
          >
            <Field label="Name" name="name" maxLength={140} />
            <div className="fields">
              <Field label="Country code" name="country" defaultValue="ZA" maxLength={2} minLength={2} />
              <Select label="Currency" name="currency" options={CURRENCIES} />
            </div>
            <Field label="Account number, IBAN or Bitcoin address" name="account" hint="Stored encrypted. Lists show only the last four characters." />
            <p className="muted small">
              In the simulator, the last four digits choose the outcome: 0002 refused, 0003 paid but the answer is lost, 0004 never arrives, 0005 slow, anything else succeeds.
            </p>
          </Form>
        </Dialog>
      )}
      {changing && (
        <Dialog title={`Change ${changing.name}`} onClose={() => setChanging(undefined)}>
          <p className="strip">
            Changed bank details are a common sign of invoice fraud. Confirm by phoning a number you already had. Payments that were already proposed will stop, and new ones count
            as riskier for 72 hours.
          </p>
          <Form
            label="Change account"
            submit={async (v) => {
              await call('PUT', `${url}/recipients/${changing.id}/account`, { accountNumber: account(changing.currency, v.account) });
              await done();
            }}
          >
            <Field label={isBitcoin(changing.currency) ? 'New Bitcoin address' : 'New account number or IBAN'} name="account" />
          </Form>
          <Form
            label={changing.status === 'active' ? 'Disable recipient' : 'Enable recipient'}
            tone=""
            submit={async () => {
              await call('PUT', `${url}/recipients/${changing.id}/status`, { status: changing.status === 'active' ? 'disabled' : 'active' });
              await done();
            }}
          />
        </Dialog>
      )}
      {open === 'limits' && (
        <Dialog title="Set payment limits" onClose={() => setOpen('')}>
          <Form
            label="Set limits"
            submit={async (v) => {
              await call('PUT', `${url}/limits`, {
                currency: v.currency,
                perTransactionMax: plain(v.one),
                dailyMax: plain(v.day),
                autoApproveMax: plain(v.auto),
                dualApprovalMin: plain(v.dual),
              });
              await done();
            }}
          >
            <Select label="Currency" name="currency" options={CURRENCIES} />
            <div className="fields">
              <Field label="Largest single payment" name="one" inputMode="decimal" />
              <Field label="Most per day" name="day" inputMode="decimal" hint="Counted for each account" />
            </div>
            <div className="fields">
              <Field label="No approval up to" name="auto" inputMode="decimal" defaultValue="0" hint="Low-risk payments only" />
              <Field label="Two approvals from" name="dual" inputMode="decimal" />
            </div>
          </Form>
        </Dialog>
      )}
    </Page>
  );
}
