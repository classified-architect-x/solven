import { useState } from 'react';
import { type Account, call, type Recipient, type Transaction, type TransactionDetail } from '../api';
import { Amount, Badge, Dialog, Field, Form, Loaded, Page, Panel, plain, Select, Tag, useApp, useLoad, when } from '../ui';

export const Simulated = ({ mode }: { mode: string }) =>
  mode === 'simulated' ? <Tag tone="warn">Simulated</Tag> : mode === 'internal' ? <Tag>Internal</Tag> : <Tag tone="info">{mode}</Tag>;

export function Transactions() {
  const { url } = useApp();
  const list = useLoad<{ transactions: Transaction[] }>(`${url}/transactions`);
  const [open, setOpen] = useState('');
  const [creating, setCreating] = useState(false);
  return (
    <Page
      title="Payments"
      actions={
        <button type="button" className="primary" onClick={() => setCreating(true)}>
          New payment or transfer
        </button>
      }
    >
      <p className="strip">Payments to recipients go to a simulator. No real money leaves any bank or wallet.</p>
      <Panel title="All payments and transfers" flush>
        <Loaded from={list} isEmpty={(d) => d.transactions.length === 0} empty="Nothing here yet. A new payment is only a proposal until someone else approves it.">
          {(d) => (
            <table>
              <thead>
                <tr>
                  <th>Reference</th>
                  <th>From</th>
                  <th>To</th>
                  <th>Status</th>
                  <th className="num">Amount</th>
                  <th>Proposed by</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {d.transactions.map((t) => (
                  <tr key={t.id} className="link" onClick={() => setOpen(t.id)}>
                    <td>
                      <button type="button" className="plain">
                        {t.reference}
                      </button>
                    </td>
                    <td>{t.source}</td>
                    <td>{t.beneficiary ?? t.destination}</td>
                    <td>
                      <Badge state={t.state} />
                    </td>
                    <td className="num">
                      <Amount value={t.amount} />
                    </td>
                    <td className="muted">
                      {t.initiatedBy.name}
                      <br />
                      <span className="small">{when(t.createdAt)}</span>
                    </td>
                    <td>
                      <Simulated mode={t.providerMode} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Loaded>
      </Panel>
      {creating && (
        <NewTransaction
          onClose={() => setCreating(false)}
          onDone={(id) => {
            setCreating(false);
            setOpen(id);
            void list.reload();
          }}
        />
      )}
      {open && (
        <Detail
          id={open}
          onClose={() => {
            setOpen('');
            void list.reload();
          }}
        />
      )}
    </Page>
  );
}

function NewTransaction({ onClose, onDone }: { onClose: () => void; onDone: (id: string) => void }) {
  const { url } = useApp();
  const accounts = useLoad<{ accounts: Account[] }>(`${url}/accounts`);
  const recipients = useLoad<{ recipients: Recipient[] }>(`${url}/recipients`);
  const [kind, setKind] = useState('external_payment');
  // One key per open form: pressing the button twice cannot create two payments.
  const [key] = useState(() => crypto.randomUUID());
  const external = kind === 'external_payment';
  const active = (accounts.data?.accounts ?? []).filter((a) => a.status === 'active');
  const option = (a: Account): [string, string] => [a.id, `${a.name} (${a.available.amount} ${a.currency} available)`];
  const people = (recipients.data?.recipients ?? []).filter((r) => r.status === 'active');
  const sources = external ? active.filter((a) => a.type === 'ASSET') : active;
  const targets = external ? active.filter((a) => a.type === 'LIABILITY' || a.type === 'EXPENSE') : active;
  const ready = sources.length > 0 && targets.length > 0 && (!external || people.length > 0);
  return (
    <Dialog title="New payment or transfer" onClose={onClose}>
      <Select
        label="What do you want to do?"
        name="kind"
        value={kind}
        onChange={(e) => setKind(e.target.value)}
        options={[
          ['external_payment', 'Pay a recipient'],
          ['internal_transfer', 'Move between my own accounts'],
        ]}
      />
      {!accounts.data || !recipients.data ? (
        <p className={accounts.error || recipients.error ? 'error' : 'muted'}>{accounts.error ?? recipients.error ?? 'Loading…'}</p>
      ) : !ready ? (
        <p className="muted">
          {external ? 'You need an asset account to pay from, a liability or expense account to record it against, and a recipient.' : 'You need two accounts.'}{' '}
          <a href="#/ledger">Accounts</a> · <a href="#/recipients">Recipients</a>
        </p>
      ) : (
        <Form
          key={kind}
          label="Propose"
          submit={async (v) => {
            const currency = active.find((a) => a.id === v.source)?.currency;
            const body = {
              kind,
              sourceAccountId: v.source,
              destinationAccountId: v.destination,
              amount: plain(v.amount),
              currency,
              reference: v.reference,
              ...(external ? { beneficiaryId: v.recipient } : {}),
            };
            onDone((await call<{ id: string }>('POST', `${url}/transactions`, body, { 'idempotency-key': key })).id);
          }}
        >
          <Select label="From" name="source" options={sources.map(option)} />
          {external && <Select label="Recipient" name="recipient" options={people.map((r) => [r.id, `${r.name} (${r.accountHint}, ${r.currency})`])} />}
          <Select label={external ? 'Record it against' : 'To'} name="destination" options={targets.map((a) => [a.id, `${a.name} (${a.currency})`])} />
          <div className="fields">
            <Field label="Amount" name="amount" inputMode="decimal" placeholder="0.00" />
            <Field label="Reference" name="reference" maxLength={140} />
          </div>
          <p className="muted small">Proposing moves nothing. The rules decide whether it needs review or approval.</p>
        </Form>
      )}
    </Dialog>
  );
}

function Detail({ id, onClose }: { id: string; onClose: () => void }) {
  const { url, me } = useApp();
  const detail = useLoad<TransactionDetail>(`${url}/transactions/${id}`);
  const [asking, setAsking] = useState('');
  const [note, setNote] = useState('');
  const act = (action: string) => async (v: Record<string, string>) => {
    const needsReason = ['reject', 'cancel', 'clear-review'].includes(action);
    const res = await call<{ answer?: string }>(
      'POST',
      `${url}/transactions/${id}/${action}`,
      needsReason ? { reason: v.reason } : action === 'approve' ? { note: v.reason || undefined } : undefined,
    );
    setAsking('');
    setNote(res.answer ?? '');
    await detail.reload();
  };
  return (
    <Dialog title="Payment record" wide onClose={onClose}>
      <Loaded from={detail}>
        {(t) => {
          const mine = t.initiatedBy.id === me.id;
          const ACTIONS: Record<string, [string, string, string][]> = {
            UNDER_REVIEW: mine
              ? [['cancel', 'Cancel', 'danger']]
              : [
                  ['clear-review', 'Clear for approval', 'primary'],
                  ['reject', 'Reject', 'danger'],
                ],
            AWAITING_APPROVAL: mine
              ? [['cancel', 'Cancel', 'danger']]
              : [
                  ['approve', 'Approve', 'primary'],
                  ['reject', 'Reject', 'danger'],
                ],
            APPROVED: [
              ['execute', t.kind === 'external_payment' ? 'Send payment' : 'Carry out transfer', 'primary'],
              ['cancel', 'Cancel', 'danger'],
            ],
            HELD: [
              ['reevaluate', 'Check again', 'primary'],
              ['cancel', 'Cancel', 'danger'],
            ],
            EXECUTING: [['reconcile', 'Ask the provider', 'primary']],
            OUTCOME_UNKNOWN: [['reconcile', 'Ask the provider', 'primary']],
          };
          const chosen = (ACTIONS[t.state] ?? []).find(([a]) => a === asking);
          return (
            <>
              <div className="spread">
                <div className="tight">
                  <Amount value={t.amount} />
                  <span>{t.reference}</span>
                </div>
                <div className="row">
                  <Badge state={t.state} />
                  <Simulated mode={t.providerMode} />
                </div>
              </div>
              {t.state === 'OUTCOME_UNKNOWN' && (
                <p className="strip bad">The provider did not confirm this payment. It may or may not have gone through, so do not pay it again. Ask the provider first.</p>
              )}
              {note && (
                <p className="notice" role="status">
                  {note}
                </p>
              )}
              {chosen ? (
                <Form key={asking} label={chosen[1]} tone={chosen[2]} submit={act(asking)}>
                  {asking === 'execute' ? (
                    <p>
                      {t.kind === 'external_payment'
                        ? `Send ${t.amount.amount} ${t.amount.currency} to ${t.beneficiary}? This cannot be undone.`
                        : `Move ${t.amount.amount} ${t.amount.currency} from ${t.source} to ${t.destination}?`}
                    </p>
                  ) : ['reconcile', 'reevaluate'].includes(asking) ? (
                    <p className="muted">This only asks for information. Nothing is sent again.</p>
                  ) : (
                    <Field
                      label={asking === 'approve' ? 'Note (optional)' : 'Reason'}
                      name="reason"
                      required={asking !== 'approve'}
                      minLength={asking === 'approve' ? 0 : 3}
                      autoFocus
                    />
                  )}
                </Form>
              ) : (
                <div className="row">
                  {(ACTIONS[t.state] ?? []).map(([a, label, tone]) => (
                    <button
                      type="button"
                      key={a}
                      className={tone}
                      onClick={() => {
                        setNote('');
                        setAsking(a);
                      }}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              )}
              {mine && (t.state === 'AWAITING_APPROVAL' || t.state === 'UNDER_REVIEW') && <p className="muted small">You proposed this, so someone else has to decide on it.</p>}
              <div className="cols">
                <dl>
                  <dt>From</dt>
                  <dd>{t.source}</dd>
                  <dt>To</dt>
                  <dd>{t.beneficiary ?? t.destination}</dd>
                  <dt>Recorded against</dt>
                  <dd>{t.destination}</dd>
                  <dt>Proposed by</dt>
                  <dd>{t.initiatedBy.name}</dd>
                  <dt>Approvals</dt>
                  <dd>
                    {t.approvalCount} of {t.requiredApprovals}
                    {t.approvals.map((a) => (
                      <div key={a.name} className="muted small">
                        {a.name}
                        {a.note ? `: ${a.note}` : ''}
                      </div>
                    ))}
                  </dd>
                  {t.reviewedBy && (
                    <>
                      <dt>Reviewed by</dt>
                      <dd>{t.reviewedBy}</dd>
                    </>
                  )}
                  <dt>Sent through</dt>
                  <dd>{t.provider === 'ledger' ? 'SOLVEN ledger only' : t.provider}</dd>
                  {t.providerReference && (
                    <>
                      <dt>Provider reference</dt>
                      <dd className="mono">{t.providerReference}</dd>
                    </>
                  )}
                  <dt>Ledger entry</dt>
                  <dd>{t.entryNumber ? `No. ${t.entryNumber}` : 'None: nothing has been posted'}</dd>
                </dl>
                {t.evaluation && (
                  <div className="tight">
                    <h2>Rules checked</h2>
                    <ul className="plain">
                      {t.evaluation.checks.map((c) => (
                        <li key={c.id} className="check">
                          <Tag tone={c.passed ? 'good' : 'warn'}>{c.passed ? 'Pass' : 'Stop'}</Tag>
                          <span className="small">{c.message}</span>
                        </li>
                      ))}
                    </ul>
                    {t.evaluation.risk && t.evaluation.risk.factors.length > 0 && (
                      <>
                        <h2>Why the risk is {t.evaluation.risk.level.toLowerCase()}</h2>
                        <ul className="plain small muted">
                          {t.evaluation.risk.factors.map((f) => (
                            <li key={f.code}>{f.explanation}</li>
                          ))}
                        </ul>
                      </>
                    )}
                  </div>
                )}
              </div>
              <div className="tight">
                <h2>History</h2>
                <div className="scroll">
                  <table>
                    <tbody>
                      {t.history.map((h) => (
                        <tr key={h.seq}>
                          <td className="muted small">{when(h.at)}</td>
                          <td>
                            <Badge state={h.to} />
                          </td>
                          <td>{h.actor}</td>
                          <td className="muted">{h.reason}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </>
          );
        }}
      </Loaded>
    </Dialog>
  );
}
