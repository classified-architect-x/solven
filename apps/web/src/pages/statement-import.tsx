import { useRef, useState } from 'react';
import { type CsvLayout, call, type MoneyLine, type StatementAccount, type StatementPreview } from '../api';
import { Amount, Dialog, onDay, Select, Tag, useApp } from '../ui';

const lines = (n: number) => `${n} ${n === 1 ? 'line' : 'lines'}`;
const MAX_BYTES = 3 * 1024 * 1024;
const FORMATS: Record<string, string> = { csv: 'CSV table', ofx: 'OFX', 'camt.053': 'camt.053 (ISO 20022)', mt940: 'MT940 (SWIFT)' };

interface Chosen {
  name: string;
  content: string;
}

function readFile(file: File): Promise<Chosen> {
  return new Promise((resolve, reject) => {
    if (file.size > MAX_BYTES) return reject(new Error('This file is larger than 3 MB. Choose a shorter period.'));
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('This file could not be opened.'));
    reader.onload = () => resolve({ name: file.name.slice(0, 200), content: String(reader.result).replace(/^[^,]*,/, '') });
    reader.readAsDataURL(file);
  });
}

/** Choose a file, see what it says, and only then import it. */
export function ImportStatement({
  accounts,
  onClose,
  onDone,
}: {
  accounts: StatementAccount[];
  onClose: () => void;
  onDone: (accountId: string, said: string) => void | Promise<void>;
}) {
  const { url } = useApp();
  const [accountId, setAccountId] = useState(accounts[0]?.id ?? '');
  const [file, setFile] = useState<Chosen>();
  const [preview, setPreview] = useState<StatementPreview>();
  const [suspected, setSuspected] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const latest = useRef(0);

  const read = async (account: string, chosen: Chosen | undefined, layout?: CsvLayout) => {
    if (!chosen || !account) return;
    const turn = ++latest.current;
    setBusy('read');
    setError('');
    try {
      const result = await call<StatementPreview>('POST', `${url}/accounts/${account}/statement/preview`, { ...chosen, ...(layout ? { layout } : {}) });
      if (turn !== latest.current) return; // a later choice has overtaken this one
      setPreview(result);
      setSuspected('');
    } catch (err) {
      if (turn !== latest.current) return;
      setError((err as Error).message);
      if (!layout) setPreview(undefined);
    } finally {
      if (turn === latest.current) setBusy('');
    }
  };
  const choose = async (picked: File | undefined) => {
    setPreview(undefined);
    setFile(undefined);
    setError('');
    if (!picked) return;
    try {
      const chosen = await readFile(picked);
      setFile(chosen);
      await read(accountId, chosen);
    } catch (err) {
      setError((err as Error).message);
    }
  };
  const save = async () => {
    setBusy('save');
    setError('');
    try {
      const done = await call<{ added: number; matched: number; known: number }>('POST', `${url}/accounts/${accountId}/statement/imports`, {
        ...file,
        ...(preview?.csv ? { layout: preview.csv.layout } : {}),
        ...(suspected ? { suspected } : {}),
      });
      await onDone(accountId, `${lines(done.added)} added, ${done.matched} ${done.matched === 1 ? 'match' : 'matches'} made with your ledger.`);
    } catch (err) {
      setError((err as Error).message);
      setBusy('');
    }
  };

  const s = preview?.statement;
  return (
    <Dialog title="Import a statement" wide onClose={onClose}>
      <p className="muted">Download it from your bank as CSV, OFX, camt.053 or MT940. SOLVEN shows you what it read before anything is kept, and does not store the file itself.</p>
      <div className="fields">
        {accounts.length > 1 ? (
          <Select
            label="Account"
            name="account"
            value={accountId}
            options={accounts.map((a) => [a.id, `${a.name} (${a.currency})`])}
            onChange={(e) => {
              setAccountId(e.target.value);
              void read(e.target.value, file);
            }}
          />
        ) : null}
        <label>
          Statement file
          <input type="file" accept=".csv,.txt,.ofx,.qfx,.xml,.sta,.940,.mt940" onChange={(e) => void choose(e.target.files?.[0])} />
        </label>
      </div>
      {busy === 'read' && <p className="muted">Reading…</p>}
      {preview?.csv && <Layout csv={preview.csv} onChange={(layout) => void read(accountId, file, layout)} />}
      {s && <WhatItSays s={s} format={FORMATS[preview.format] ?? preview.format} suspected={suspected} setSuspected={setSuspected} />}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {s && (
        <div className="row">
          <button type="button" className="primary" disabled={busy !== '' || (s.suspectedTotal > 0 && !suspected)} onClick={() => void save()}>
            {busy === 'save' ? 'Working…' : 'Import'}
          </button>
          {s.suspectedTotal > 0 && !suspected && <span className="muted small">First say what to do with the lines that look familiar.</span>}
        </div>
      )}
    </Dialog>
  );
}

const Lines = ({ lines }: { lines: MoneyLine[] }) => (
  <table>
    <tbody>
      {lines.map((l, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: a fixed sample without ids
        <tr key={i}>
          <td className="muted">{onDay(l.date)}</td>
          <td>{l.description}</td>
          <td className="num">
            <Amount value={l.amount} />
          </td>
        </tr>
      ))}
    </tbody>
  </table>
);

function WhatItSays({
  s,
  format,
  suspected,
  setSuspected,
}: {
  s: NonNullable<StatementPreview['statement']>;
  format: string;
  suspected: string;
  setSuspected: (v: string) => void;
}) {
  const all = s.moneyIn.count + s.moneyOut.count;
  return (
    <>
      <dl>
        <dt>File</dt>
        <dd>
          {format}
          {s.bankAccount && `, bank account ending in ${s.bankAccount}`}
        </dd>
        <dt>Period</dt>
        <dd>
          {onDay(s.from)} to {onDay(s.to)}
        </dd>
        <dt>Money in</dt>
        <dd>
          <Amount value={s.moneyIn.total} /> <span className="muted">in {lines(s.moneyIn.count)}</span>
        </dd>
        <dt>Money out</dt>
        <dd>
          <Amount value={s.moneyOut.total} /> <span className="muted">in {lines(s.moneyOut.count)}</span>
        </dd>
        {s.closing && (
          <>
            <dt>Balance</dt>
            <dd>
              {s.checked && s.opening && (
                <>
                  <Amount value={s.opening} /> at the start,{' '}
                </>
              )}
              <Amount value={s.closing} /> at the end
            </dd>
          </>
        )}
        <dt>Complete?</dt>
        <dd>{s.checked ? <Tag tone="good">Yes, its balances add up</Tag> : <Tag>This file gives no way to prove it</Tag>}</dd>
        <dt>New</dt>
        <dd>
          {s.fresh} of {lines(all)}
          {s.known > 0 && `, ${s.known} imported before`}
        </dd>
      </dl>
      {s.gapAfter && s.gapAfter.minor !== '0' && (
        <p className="strip bad">
          With this file, <Amount value={s.gapAfter} /> would still be unexplained between your statements. A statement in between may be missing. You can import this one now and
          the missing one later.
        </p>
      )}
      {s.notes.map((n) => (
        <p key={n} className="muted small">
          {n}
        </p>
      ))}
      {s.suspectedTotal > 0 && (
        <fieldset>
          <legend>
            {s.suspectedTotal === 1 ? 'One line looks' : `${s.suspectedTotal} lines look`} like {s.suspectedTotal === 1 ? 'one' : 'ones'} you already have
          </legend>
          <ul className="plain">
            {s.suspected.slice(0, 5).map((l, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: a fixed sample without ids
              <li key={i}>
                {onDay(l.date)} {l.description}, <Amount value={l.amount} />
                <div className="small muted">
                  Already there: {onDay(l.likeDate)} {l.likeDescription}
                </div>
              </li>
            ))}
          </ul>
          <label className="tick">
            <input type="radio" name="suspected" checked={suspected === 'leave_out'} onChange={() => setSuspected('leave_out')} />
            They are the same. Leave them out.
          </label>
          <label className="tick">
            <input type="radio" name="suspected" checked={suspected === 'add'} onChange={() => setSuspected('add')} />
            They are different transactions. Add them.
          </label>
        </fieldset>
      )}
      <div>
        <p className="muted small">
          {s.lines.length < all ? `The first ${s.lines.length} lines as SOLVEN read them.` : 'The lines as SOLVEN read them.'} Check that money out has a minus.
        </p>
        <Lines lines={s.lines} />
      </div>
    </>
  );
}

/** Every bank lays out its CSV files differently. SOLVEN guesses, and a person can correct it. */
function Layout({ csv, onChange }: { csv: NonNullable<StatementPreview['csv']>; onChange: (layout: CsvLayout) => void }) {
  const { layout, columns, problem } = csv;
  // Stays open once it was needed, because the next answer is often in it too.
  const [unclear] = useState(problem !== null);
  const set = (change: Partial<CsvLayout>) => onChange({ ...layout, ...change });
  const options: [string, string][] = [['', 'Not in this file'], ...columns.map((c, i): [string, string] => [String(i), c])];
  const column = (label: string, key: 'date' | 'amount' | 'direction' | 'moneyIn' | 'moneyOut' | 'balance') => (
    <Select
      label={label}
      name={key}
      required={false}
      value={layout[key] === null ? '' : String(layout[key])}
      options={options}
      onChange={(e) => set({ [key]: e.target.value === '' ? null : Number(e.target.value) })}
    />
  );
  return (
    <details open={unclear}>
      <summary>How this file is laid out</summary>
      <div className="stack">
        {problem && (
          <p className="strip bad" role="alert">
            {problem}
          </p>
        )}
        <div className="scroll">
          <table>
            <thead>
              <tr>
                {columns.map((c, i) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: columns are known by their position
                  <th key={i}>{c}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {csv.sample.slice(0, 3).map((row, r) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: a fixed sample without ids
                <tr key={r}>
                  {columns.map((_, i) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: columns are known by their position
                    <td key={i}>{row[i]}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="fields">
          {column('Date', 'date')}
          {column('Amount', 'amount')}
          {column('Money in', 'moneyIn')}
          {column('Money out', 'moneyOut')}
          {column('Says debit or credit', 'direction')}
          {column('Balance', 'balance')}
        </div>
        <fieldset>
          <legend>Description</legend>
          <div className="row">
            {columns.map((c, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: columns are known by their position
              <label key={i} className="tick">
                <input
                  type="checkbox"
                  checked={layout.description.includes(i)}
                  onChange={(e) => set({ description: e.target.checked ? [...layout.description, i].sort((a, b) => a - b) : layout.description.filter((x) => x !== i) })}
                />
                {c}
              </label>
            ))}
          </div>
        </fieldset>
        <div className="fields">
          <Select
            label="Dates are written"
            name="dateOrder"
            required={false}
            value={layout.dateOrder ?? ''}
            options={[
              ['', 'Not clear'],
              ['DMY', 'Day, month, year'],
              ['MDY', 'Month, day, year'],
              ['YMD', 'Year, month, day'],
            ]}
            onChange={(e) => set({ dateOrder: e.target.value || null })}
          />
          <Select
            label="Before the cents"
            name="decimal"
            required={false}
            value={layout.decimal ?? ''}
            options={[
              ['', 'Not clear'],
              ['.', 'A point: 1,234.50'],
              [',', 'A comma: 1.234,50'],
            ]}
            onChange={(e) => set({ decimal: e.target.value || null })}
          />
          <label>
            Rows above the first transaction
            <input type="number" min={0} max={1000} value={layout.skip} onChange={(e) => set({ skip: Math.min(1000, Math.max(0, Number(e.target.value) || 0)) })} />
          </label>
        </div>
        <label className="tick">
          <input type="checkbox" checked={layout.plusIsOut} onChange={(e) => set({ plusIsOut: e.target.checked })} />
          Plus means money out, as in some credit card files
        </label>
      </div>
    </details>
  );
}
