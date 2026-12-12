import { useState } from 'react';
import { type Account, type BankLine, call, type LedgerLine, type Money, type MoneyLine, type StatementAccount, type StatementDetail } from '../api';
import { Amount, Dialog, Field, Form, Loaded, onDay, Page, Panel, Select, Tag, total, useApp, useLoad, when } from '../ui';
import { ReadFromBank, useConnections } from './banks';
import { ImportStatement } from './statement-import';

/** #/statements shows every account, #/statements/<id> one of them. */
export function Statements() {
  const { url } = useApp();
  const accounts = useLoad<{ accounts: StatementAccount[] }>(`${url}/statements`);
  const [importing, setImporting] = useState(false);
  const chosen = location.hash.split('/')[2];
  if (chosen) return <OneAccount key={chosen} id={chosen} accounts={accounts.data?.accounts ?? []} />;
  const usable = (accounts.data?.accounts ?? []).filter((a) => a.status === 'active' && !a.readFromBank);
  return (
    <Page
      title="Bank statements"
      actions={
        <button type="button" className="primary" disabled={!usable.length} onClick={() => setImporting(true)}>
          Import a statement
        </button>
      }
    >
      <p className="muted">SOLVEN compares what your bank says with your ledger. Importing a statement moves no money and changes nothing in the ledger.</p>
      <Panel title="Accounts" flush>
        <Loaded
          from={accounts}
          isEmpty={(d) => !d.accounts.some((a) => a.imports)}
          empty={
            usable.length ? (
              'Nothing has been imported yet. Download a statement from your bank, then choose “Import a statement”.'
            ) : (
              <>
                You need an account for your bank first. <a href="#/ledger">Open one</a> of the type “asset”, or “liability” for a credit card.
              </>
            )
          }
        >
          {(d) => (
            <table>
              <thead>
                <tr>
                  <th>Account</th>
                  <th>Statements until</th>
                  <th>Compared with the ledger</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {d.accounts
                  .filter((a) => a.imports)
                  .map((a) => (
                    <tr key={a.id}>
                      <td>
                        {a.name}
                        <div className="small muted">
                          {a.code}
                          {a.bankAccount && `, bank account ending in ${a.bankAccount}`}
                        </div>
                      </td>
                      <td>{onDay(a.coveredTo)}</td>
                      <td>
                        <Verdict account={a} />
                      </td>
                      <td>
                        <a href={`#/statements/${a.id}`}>Open</a>
                      </td>
                    </tr>
                  ))}
              </tbody>
            </table>
          )}
        </Loaded>
      </Panel>
      {importing && <ImportStatement accounts={usable} onClose={() => setImporting(false)} onDone={(id) => location.assign(`#/statements/${id}`)} />}
    </Page>
  );
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function Verdict({ account: a }: { account: StatementAccount }) {
  const gap = a.gap !== null && a.gap.minor !== '0';
  if (!gap && !a.openLines && !a.overdueEntries) return <Tag tone="good">Agrees</Tag>;
  return (
    <div className="row">
      {gap && <Tag tone="bad">Statements do not add up</Tag>}
      {a.overdueEntries > 0 && <Tag tone="bad">{count(a.overdueEntries, 'entry', 'entries')} not at the bank</Tag>}
      {a.openLines > 0 && <Tag tone="warn">{count(a.openLines, 'line', 'lines')} not in the ledger</Tag>}
    </div>
  );
}

function OneAccount({ id, accounts }: { id: string; accounts: StatementAccount[] }) {
  const { url } = useApp();
  const base = `${url}/accounts/${id}/statement`;
  const detail = useLoad<StatementDetail>(base);
  const [importing, setImporting] = useState(false);
  const [notice, setNotice] = useState('');
  const account = accounts.find((a) => a.id === id);
  const connections = useConnections();
  const connection = connections.data?.connections.find((c) => c.feeds.some((f) => f.ledgerAccountId === id));
  const feed = connection?.feeds.find((f) => f.ledgerAccountId === id);
  return (
    <Page
      title={detail.data?.account.name ?? 'Bank statements'}
      actions={
        <>
          <a href="#/statements">All accounts</a>
          {!feed && (
            <button type="button" className="primary" disabled={account?.status !== 'active'} onClick={() => setImporting(true)}>
              Import a statement
            </button>
          )}
        </>
      }
    >
      {notice && (
        <p className="notice" role="status">
          {notice}
        </p>
      )}
      {connection && feed && (
        <ReadFromBank
          connection={connection}
          feed={feed}
          reload={async () => {
            await Promise.all([detail.reload(), connections.reload()]);
          }}
        />
      )}
      <Loaded from={detail}>
        {(d) => (
          <>
            {d.covered ? (
              <>
                <Comparison d={d} />
                <Work d={d} base={base} reload={detail.reload} say={setNotice} />
                <Matched d={d} base={base} reload={detail.reload} />
                <Imports d={d} base={base} reload={detail.reload} />
              </>
            ) : (
              <p className="muted">{feed ? 'The bank has sent nothing that is finished yet.' : 'No statement has been imported for this account yet.'}</p>
            )}
          </>
        )}
      </Loaded>
      {importing && account && (
        <ImportStatement
          accounts={[account]}
          onClose={() => setImporting(false)}
          onDone={async (_, said) => {
            setImporting(false);
            setNotice(said);
            await detail.reload();
          }}
        />
      )}
    </Page>
  );
}

/** The same sum an accountant would write down, so that nobody has to take the result on trust. */
function Comparison({ d }: { d: StatementDetail }) {
  const { bankBalance: bank, gap } = d;
  const agrees = !d.bank.total && !d.ledger.overdue && (gap === null || gap.minor === '0');
  const minus = (m: Money) => total([{ ...m, minor: (-BigInt(m.minor)).toString() }], m.currency);
  const rows: [string, Money][] = bank
    ? [
        [`The bank’s balance on ${onDay(bank.on)}`, bank.amount],
        ...(bank.later.minor === '0' ? [] : [['Statement lines after that day', bank.later] as [string, Money]]),
        ...(d.bank.total ? [['On the statement, not in the ledger', minus(d.bank.sum)] as [string, Money]] : []),
        ...(d.ledger.total ? [['In the ledger, not on the statement', d.ledger.sum] as [string, Money]] : []),
        ...(gap && gap.minor !== '0' ? [['Missing from the imported statements', minus(gap)] as [string, Money]] : []),
      ]
    : [];
  return (
    <Panel title="Bank and ledger">
      <div className="stack">
        {agrees ? (
          <p className="notice">
            {gap === null ? 'Every statement line is in the ledger. The first file gave no balance, so SOLVEN could not notice a missing line.' : 'The bank and the ledger agree.'}
          </p>
        ) : (
          <ul className="plain">
            {gap && gap.minor !== '0' && (
              <li>
                <Tag tone="bad">Check</Tag> The imported statements do not add up. Part of the period may be missing, or a line was counted twice.
              </li>
            )}
            {d.ledger.overdue > 0 && (
              <li>
                <Tag tone="bad">Check</Tag> {count(d.ledger.overdue, 'ledger entry', 'ledger entries')} should be on the statement by now, but{' '}
                {d.ledger.overdue === 1 ? 'is' : 'are'} not. The money may never have moved.
              </li>
            )}
            {d.bank.total > 0 && (
              <li>
                <Tag tone="warn">To do</Tag> {count(d.bank.total, 'statement line is', 'statement lines are')} not in the ledger yet.
              </li>
            )}
          </ul>
        )}
        {bank && (
          <dl className="sum">
            {rows.map(([label, value]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd>
                  <Amount value={value} />
                </dd>
              </div>
            ))}
            <div className="result">
              <dt>The ledger’s balance</dt>
              <dd>
                <Amount value={d.ledgerBalance} />
              </dd>
            </div>
          </dl>
        )}
      </div>
    </Panel>
  );
}

interface Shared {
  d: StatementDetail;
  base: string;
  reload: () => Promise<void>;
}

/** The two lists of what does not fit yet, and what can be done about it. */
function Work({ d, base, reload, say }: Shared & { say: (text: string) => void }) {
  const [bank, setBank] = useState<string[]>([]);
  const [ledger, setLedger] = useState<string[]>([]);
  const [recording, setRecording] = useState<BankLine[]>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const bankLines = d.bank.lines.filter((l) => bank.includes(l.id));
  const ledgerLines = d.ledger.lines.filter((l) => ledger.includes(l.id));
  const { currency } = d.account;
  const [left, right] = [total(amounts(bankLines, d), currency), total(amounts(ledgerLines, d), currency)];
  const chosen = bankLines.length + ledgerLines.length;

  const act = async (work: () => Promise<string>) => {
    setBusy(true);
    setError('');
    say('');
    try {
      say(await work());
      setBank([]);
      setLedger([]);
      await reload();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const match = (bankLineIds: string[], ledgerLineIds: string[]) =>
    act(async () => {
      await call('POST', `${base}/matches`, { bankLineIds, ledgerLineIds });
      return 'Matched.';
    });
  const matchReady = () =>
    act(async () => {
      const { matched } = await call<{ matched: number }>('POST', `${base}/matches/ready`);
      return `${count(matched, 'match', 'matches')} made.`;
    });
  const toggle = (list: string[], set: (l: string[]) => void, id: string) => set(list.includes(id) ? list.filter((x) => x !== id) : [...list, id]);

  return (
    <>
      {d.ready > 0 && (
        <p className="strip">
          {count(d.ready, 'line fits', 'lines fit')} a ledger entry beyond doubt.{' '}
          <button type="button" className="plain" disabled={busy} onClick={() => void matchReady()}>
            Match {d.ready === 1 ? 'it' : 'them'}
          </button>
        </p>
      )}
      {d.bank.total > 0 && (
        <Panel title={`On the statement, not in the ledger (${d.bank.total})`} flush>
          <ul className="plain flush">
            {d.bank.lines.map((l) => (
              <li key={l.id} className="line">
                <input type="checkbox" aria-label={`Choose ${l.description}`} checked={bank.includes(l.id)} onChange={() => toggle(bank, setBank, l.id)} />
                <span className="muted">{onDay(l.date)}</span>
                <div>
                  {l.description}
                  {l.opening && <div className="small muted">What was already in the account. It usually belongs to your capital.</div>}
                  {l.openPayment && (
                    <div className="small">
                      May be <a href={`#/transactions/${l.openPayment.id}`}>{l.openPayment.reference}</a>, a payment that is not finished yet.
                    </div>
                  )}
                  {l.candidates.map((c) => (
                    <div key={c.id} className="small">
                      Same amount: entry {c.entryNumber}, {c.description}, {onDay(c.date)}{' '}
                      <button type="button" className="plain" disabled={busy} onClick={() => void match([l.id], [c.id])}>
                        Match
                      </button>
                    </div>
                  ))}
                </div>
                <Amount value={l.amount} />
                <button type="button" disabled={busy} onClick={() => setRecording([l])}>
                  Record
                </button>
              </li>
            ))}
          </ul>
          <More shown={d.bank.lines.length} all={d.bank.total} />
        </Panel>
      )}
      {d.ledger.total > 0 && (
        <Panel title={`In the ledger, not on the statement (${d.ledger.total})`} flush>
          <ul className="plain flush">
            {d.ledger.lines.map((l: LedgerLine) => (
              <li key={l.id} className="line">
                <input type="checkbox" aria-label={`Choose entry ${l.entryNumber}`} checked={ledger.includes(l.id)} onChange={() => toggle(ledger, setLedger, l.id)} />
                <span className="muted">{onDay(l.date)}</span>
                <div>
                  {l.description}
                  <div className="small muted">Entry {l.entryNumber}</div>
                </div>
                <Amount value={l.amount} />
                <span>{l.overdue ? <Tag tone="bad">Should be there</Tag> : <Tag>Not expected yet</Tag>}</span>
              </li>
            ))}
          </ul>
          <More shown={d.ledger.lines.length} all={d.ledger.total} />
        </Panel>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {chosen > 0 && (
        <section className="chosen" aria-label="Chosen lines">
          <span>
            Statement <Amount value={left} /> · Ledger <Amount value={right} />
          </span>
          <div className="row">
            <button type="button" className="primary" disabled={busy || chosen < 2 || left.minor !== right.minor} onClick={() => void match(bank, ledger)}>
              These belong together
            </button>
            <button type="button" disabled={busy || !bankLines.length || ledgerLines.length > 0} onClick={() => setRecording(bankLines)}>
              Record in the ledger
            </button>
            <button
              type="button"
              className="plain"
              onClick={() => {
                setBank([]);
                setLedger([]);
              }}
            >
              Clear
            </button>
          </div>
        </section>
      )}
      {recording && (
        <Record
          d={d}
          base={base}
          lines={recording}
          onClose={() => setRecording(undefined)}
          onDone={async (entries) => {
            setRecording(undefined);
            setBank([]);
            setLedger([]);
            say(`${count(entries, 'entry', 'entries')} posted to the ledger.`);
            await reload();
          }}
        />
      )}
    </>
  );
}

/** An empty choice still needs to know how many cents the currency has. */
const amounts = (lines: MoneyLine[], d: StatementDetail) => (lines.length ? lines.map((l) => l.amount) : [{ ...d.ledgerBalance, minor: '0' }]);

const More = ({ shown, all }: { shown: number; all: number }) =>
  shown < all ? (
    <p className="empty small">
      Showing the first {shown} of {all}. The rest appear as these are dealt with.
    </p>
  ) : null;

function Record({ d, base, lines, onClose, onDone }: { d: StatementDetail; base: string; lines: BankLine[]; onClose: () => void; onDone: (entries: number) => Promise<void> }) {
  const { url } = useApp();
  const accounts = useLoad<{ accounts: Account[] }>(`${url}/accounts`);
  const [doubt, setDoubt] = useState(false);
  const [sure, setSure] = useState(false);
  const { currency } = d.account;
  const sum = total(
    lines.map((l) => l.amount),
    currency,
  );
  const incoming = !sum.minor.startsWith('-');
  // What the money was for comes first: income when it came in, costs when it went out.
  const likely = lines.every((l) => l.opening) ? 'EQUITY' : incoming ? 'REVENUE' : 'EXPENSE';
  const choices = (accounts.data?.accounts ?? [])
    .filter((a) => a.status === 'active' && a.currency === currency && a.id !== d.account.id)
    .sort((a, b) => Number(b.type === likely) - Number(a.type === likely))
    .map((a): [string, string] => [a.id, `${a.name} (${a.type.toLowerCase()})`]);
  const [only] = lines;
  return (
    <Dialog title="Record in the ledger" onClose={onClose}>
      <p>
        {lines.length === 1 ? only?.description : count(lines.length, 'line', 'lines')}, <Amount value={sum} />
      </p>
      <p className="muted small">{lines.length === 1 ? 'This posts an entry' : 'This posts an entry for each line'}, dated as the bank dated it. No money moves.</p>
      <Loaded
        from={accounts}
        isEmpty={() => choices.length === 0}
        empty={
          <>
            There is no other account in {currency}. <a href="#/ledger">Open one first</a>, for example for bank charges (expense) or sales (revenue).
          </>
        }
      >
        {() => (
          <Form
            label="Post to the ledger"
            submit={async (v) => {
              try {
                const { entries } = await call<{ entries: number }>('POST', `${base}/entries`, {
                  bankLineIds: lines.map((l) => l.id),
                  otherAccountId: v.other,
                  ...(v.description ? { description: v.description } : {}),
                  ...(sure ? { notAnOpenPayment: true } : {}),
                });
                await onDone(entries);
              } catch (err) {
                if ((err as { code?: string }).code === 'OPEN_PAYMENT') setDoubt(true);
                throw err;
              }
            }}
          >
            <Select label={incoming ? 'Where did it come from?' : 'What was it for?'} name="other" options={choices} />
            <Field label="Description" name="description" required={false} maxLength={200} placeholder={lines.length === 1 ? only?.description : 'The bank’s own words'} />
            {doubt && (
              <label className="tick">
                <input type="checkbox" checked={sure} onChange={(e) => setSure(e.target.checked)} />I checked: this is something else, not that payment.
              </label>
            )}
          </Form>
        )}
      </Loaded>
    </Dialog>
  );
}

const HOW = { automatic: 'matched by SOLVEN', manual: 'matched by hand', recorded: 'recorded from the statement' } as const;

function Matched({ d, base, reload }: Shared) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const undo = async (id: string) => {
    setBusy(id);
    setError('');
    try {
      await call('DELETE', `${base}/matches/${id}`);
      await reload();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy('');
    }
  };
  const side = (lines: (MoneyLine & { entryNumber?: number })[], none: string) =>
    lines.length ? (
      lines.map((l, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: these lines have no id and never change order
        <div key={i}>
          {l.description} <span className="small muted">{l.entryNumber ? `entry ${l.entryNumber}, ${onDay(l.date)}` : onDay(l.date)}</span>
        </div>
      ))
    ) : (
      <span className="muted">{none}</span>
    );
  return (
    <Panel title="Matched" flush>
      {error && (
        <p className="empty error" role="alert">
          {error}
        </p>
      )}
      {d.matches.length === 0 ? (
        <p className="empty">Nothing has been matched yet.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>On the statement</th>
              <th>In the ledger</th>
              <th className="num">Amount</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {d.matches.map((m) => (
              <tr key={m.id}>
                <td>{side(m.bank, 'Nothing: these entries cancel each other')}</td>
                <td>
                  {side(m.ledger, 'Nothing: these lines cancel each other')}
                  <div className="small muted">
                    {HOW[m.how]}
                    {m.how !== 'automatic' && `, ${m.by}`}
                  </div>
                </td>
                <td className="num">
                  <Amount
                    value={total(
                      (m.bank.length ? m.bank : m.ledger).map((l) => l.amount),
                      d.account.currency,
                    )}
                  />
                </td>
                <td>
                  <button type="button" className="plain" disabled={busy !== ''} onClick={() => void undo(m.id)}>
                    {busy === m.id ? 'Working…' : 'Undo'}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {d.matches.length === 100 && <p className="empty small">Showing the newest 100.</p>}
    </Panel>
  );
}

const SHOWN_IMPORTS = 20;

function Imports({ d, base, reload }: Shared) {
  const [removing, setRemoving] = useState<StatementDetail['imports'][number]>();
  const [removingAll, setRemovingAll] = useState(false);
  return (
    <Panel
      title="Imports"
      flush
      actions={
        d.imports.length > 1 && (
          <button type="button" className="plain" onClick={() => setRemovingAll(true)}>
            Remove all
          </button>
        )
      }
    >
      <table>
        <thead>
          <tr>
            <th>File</th>
            <th>Period</th>
            <th className="num">New lines</th>
            <th>Complete?</th>
            <th>Imported</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {d.imports.slice(0, SHOWN_IMPORTS).map((i) => (
            <tr key={i.id}>
              <td>
                {i.fileName}
                {i.format !== 'bank' && <div className="small muted">{i.format}</div>}
              </td>
              <td>
                {onDay(i.from)} to {onDay(i.to)}
              </td>
              <td className="num">{i.added}</td>
              <td>{i.checked ? <Tag tone="good">Proved by its balances</Tag> : <Tag>Cannot be proved</Tag>}</td>
              <td className="small muted">
                {when(i.importedAt)}
                <br />
                {i.importedBy}
              </td>
              <td>
                {i.canRemove && (
                  <button type="button" className="plain" onClick={() => setRemoving(i)}>
                    Remove
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {d.imports.length > SHOWN_IMPORTS && <p className="empty small">Showing the newest {SHOWN_IMPORTS}.</p>}
      {removingAll && (
        <Dialog title="Remove every import" onClose={() => setRemovingAll(false)}>
          <p className="muted">
            All statement lines of this account and their matches go. Entries already posted to the ledger stay there. You can import or read everything again later.
          </p>
          <Form
            label="Remove all"
            tone="danger"
            submit={async () => {
              await call('DELETE', `${base}/imports`);
              setRemovingAll(false);
              await reload();
            }}
          />
        </Dialog>
      )}
      {removing && (
        <Dialog title="Remove this import" onClose={() => setRemoving(undefined)}>
          <p>
            {removing.fileName}, {count(removing.added, 'line', 'lines')}
          </p>
          <p className="muted">Its lines and their matches go. Entries already posted to the ledger stay there. You can import the file again later.</p>
          <Form
            label="Remove import"
            tone="danger"
            submit={async () => {
              await call('DELETE', `${base}/imports/${removing.id}`);
              setRemoving(undefined);
              await reload();
            }}
          />
        </Dialog>
      )}
    </Panel>
  );
}
