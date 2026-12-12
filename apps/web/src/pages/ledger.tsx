import { useState } from 'react';
import { type Account, call, type Money } from '../api';
import { Amount, Badge, CURRENCIES, Dialog, Field, Form, Loaded, onDay, Page, Panel, plain, Select, Tag, useApp, useLoad, when } from '../ui';

interface Line {
  accountId: string;
  name: string;
  direction: string;
  amount: Money;
}
interface Entry {
  id: string;
  number: number;
  kind: string;
  description: string;
  reversed: boolean;
  happenedOn: string | null;
  postedAt: string;
  postedBy: string;
  lines: Line[];
}
const today = () => new Date().toLocaleDateString('sv');
const TYPES: [string, string][] = [
  ['ASSET', 'Asset: money or things you own'],
  ['LIABILITY', 'Liability: what you owe'],
  ['EQUITY', 'Equity: the owners’ share'],
  ['REVENUE', 'Revenue: what you earn'],
  ['EXPENSE', 'Expense: what you spend'],
];

const Side = ({ entry, side }: { entry: Entry; side: string }) => (
  <td className="num">
    {entry.lines.map((l) => (
      <div key={l.accountId + l.direction}>{l.direction === side ? <Amount value={l.amount} /> : '\u00a0'}</div>
    ))}
  </td>
);

export function Ledger() {
  const { url } = useApp();
  const accounts = useLoad<{ accounts: Account[] }>(`${url}/accounts`);
  const journal = useLoad<{ entries: Entry[] }>(`${url}/journal?limit=50`);
  const [open, setOpen] = useState<'' | 'account' | 'entry'>('');
  const [reversing, setReversing] = useState<Entry>();
  const done = async () => {
    setOpen('');
    setReversing(undefined);
    await Promise.all([accounts.reload(), journal.reload()]);
  };
  const active = (accounts.data?.accounts ?? []).filter((a) => a.status === 'active');
  const choices = active.map((a): [string, string] => [a.id, `${a.name} (${a.currency})`]);
  return (
    <Page
      title="Accounts and ledger"
      actions={
        <>
          <button type="button" onClick={() => setOpen('entry')} disabled={active.length < 2}>
            Post an entry
          </button>
          <button type="button" className="primary" onClick={() => setOpen('account')}>
            Open an account
          </button>
        </>
      }
    >
      <p className="muted">These balances are SOLVEN’s own records, not a statement from a bank or wallet.</p>
      <Panel title="Accounts" flush>
        <Loaded
          from={accounts}
          isEmpty={(d) => d.accounts.length === 0}
          empty="No accounts yet. Start with one for your bank balance (asset), one for money you owe (liability) and one for opening capital (equity)."
        >
          {(d) => (
            <table>
              <thead>
                <tr>
                  <th>Code</th>
                  <th>Name</th>
                  <th>Type</th>
                  <th className="num">Ledger balance</th>
                  <th className="num">Set aside</th>
                  <th className="num">Available</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {d.accounts.map((a) => (
                  <tr key={a.id}>
                    <td className="mono">{a.code}</td>
                    <td>{a.name}</td>
                    <td className="muted">{a.type.toLowerCase()}</td>
                    <td className="num">
                      <Amount value={a.ledgerBalance} />
                    </td>
                    <td className="num muted">
                      <Amount value={a.held} />
                    </td>
                    <td className="num">
                      <Amount value={a.available} />
                    </td>
                    <td>{a.frozen ? <Tag tone="bad">Frozen</Tag> : a.status === 'closed' ? <Badge state="closed" /> : null}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Loaded>
      </Panel>
      <Panel title="Journal" flush>
        <Loaded from={journal} isEmpty={(d) => d.entries.length === 0} empty="Nothing has been posted.">
          {(d) => (
            <table>
              <thead>
                <tr>
                  <th>No.</th>
                  <th>Description</th>
                  <th>Account</th>
                  <th className="num">Debit</th>
                  <th className="num">Credit</th>
                  <th>Posted</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {d.entries.map((e) => (
                  <tr key={e.id}>
                    <td className="num">{e.number}</td>
                    <td>
                      {e.description}
                      <br />
                      <span className="small muted">
                        {e.kind}
                        {e.happenedOn && `, for ${onDay(e.happenedOn)}`}
                      </span>
                    </td>
                    <td>
                      {e.lines.map((l) => (
                        <div key={l.accountId + l.direction}>{l.name}</div>
                      ))}
                    </td>
                    <Side entry={e} side="DEBIT" />
                    <Side entry={e} side="CREDIT" />
                    <td className="muted small">
                      {when(e.postedAt)}
                      <br />
                      {e.postedBy}
                    </td>
                    <td>
                      {e.reversed ? (
                        <Tag>Reversed</Tag>
                      ) : e.kind === 'manual' ? (
                        <button type="button" className="plain" onClick={() => setReversing(e)}>
                          Reverse
                        </button>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Loaded>
      </Panel>
      {open === 'account' && (
        <Dialog title="Open an account" onClose={() => setOpen('')}>
          <Form
            label="Open account"
            submit={async (v) => {
              await call('POST', `${url}/accounts`, { code: (v.code ?? '').toUpperCase(), name: v.name, type: v.type, currency: v.currency });
              await done();
            }}
          >
            <div className="fields">
              <Field label="Code" name="code" maxLength={30} placeholder="BANK" />
              <Field label="Name" name="name" placeholder="Main bank account" maxLength={100} />
            </div>
            <Select label="Type" name="type" options={TYPES} />
            <Select label="Currency" name="currency" options={CURRENCIES} />
          </Form>
        </Dialog>
      )}
      {open === 'entry' && (
        <Dialog title="Post an entry" onClose={() => setOpen('')}>
          <p className="muted small">Entries cannot be edited afterwards, only reversed. To record an opening bank balance: debit the bank, credit capital.</p>
          <Form
            label="Post entry"
            submit={async (v) => {
              const amount = plain(v.amount);
              await call('POST', `${url}/journal`, {
                description: v.description,
                ...(v.happenedOn ? { happenedOn: v.happenedOn } : {}),
                lines: [
                  { accountId: v.debit, direction: 'DEBIT', amount },
                  { accountId: v.credit, direction: 'CREDIT', amount },
                ],
              });
              await done();
            }}
          >
            <div className="fields">
              <Field label="Description" name="description" maxLength={200} />
              <Field label="When it happened" name="happenedOn" type="date" required={false} max={today()} hint="Leave empty for today." />
            </div>
            <div className="fields">
              <Select label="Debit" name="debit" options={choices} />
              <Select label="Credit" name="credit" defaultValue={active[1]?.id} options={choices} />
            </div>
            <Field label="Amount" name="amount" inputMode="decimal" placeholder="0.00" />
          </Form>
        </Dialog>
      )}
      {reversing && (
        <Dialog title={`Reverse entry ${reversing.number}`} onClose={() => setReversing(undefined)}>
          <Form
            label="Reverse entry"
            tone="danger"
            submit={async (v) => {
              await call('POST', `${url}/journal/${reversing.id}/reverse`, { reason: v.reason });
              await done();
            }}
          >
            <p className="muted">Both entries stay in the journal.</p>
            <Field label="Reason" name="reason" minLength={3} />
          </Form>
        </Dialog>
      )}
    </Page>
  );
}
