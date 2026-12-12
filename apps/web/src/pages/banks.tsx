import { useState } from 'react';
import { type Account, type Bank, type BankConnection, type BankFeed, call } from '../api';
import { Dialog, Field, Form, Loaded, onDay, Panel, Select, Tag, useApp, useLoad, when } from '../ui';

type ReadResult = { outcome: string; added?: number; matched?: number; notes?: string[]; message?: string };

export const useConnections = () => {
  const { url } = useApp();
  return useLoad<{ connections: BankConnection[] }>(`${url}/bank-connections`);
};

const said = (r: ReadResult) =>
  r.outcome === 'kept'
    ? `${r.added} new ${r.added === 1 ? 'line' : 'lines'}, ${r.matched} ${r.matched === 1 ? 'match' : 'matches'} made.`
    : r.outcome === 'nothing_new'
      ? 'Nothing new at the bank.'
      : (r.message ?? 'The bank changed its own history, so nothing new was kept.');

/** Reads one account now, and says what came of it. */
export function useReadNow(connectionId: string, feedId: string, then: () => Promise<void>) {
  const { url } = useApp();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const read = async () => {
    setBusy(true);
    setMessage('');
    try {
      setMessage(said(await call<ReadResult>('POST', `${url}/bank-connections/${connectionId}/feeds/${feedId}/read`)));
      await then();
    } catch (err) {
      setMessage((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return { busy, message, read };
}

/** Banks that are read directly, shown on the Connections page. */
export function Banks() {
  const connections = useConnections();
  const banks = useLoad<{ banks: Bank[] }>('/v1/banks');
  const [connecting, setConnecting] = useState(false);
  const known = banks.data?.banks ?? [];
  return (
    <Panel
      title="Banks"
      actions={
        <button type="button" className="primary" disabled={!known.length} onClick={() => setConnecting(true)}>
          Connect a bank
        </button>
      }
    >
      <Loaded
        from={connections}
        isEmpty={(d) => d.connections.length === 0}
        empty="No bank is connected. SOLVEN can read a test bank with made-up money for now. It cannot pay from a bank."
      >
        {(d) => (
          <div className="stack">
            {d.connections.map((c) => (
              <Connection key={c.id} connection={c} bank={known.find((b) => b.id === c.bank)} reload={connections.reload} />
            ))}
          </div>
        )}
      </Loaded>
      {connecting && (
        <Connect
          banks={known}
          onClose={() => setConnecting(false)}
          onDone={async () => {
            setConnecting(false);
            await connections.reload();
          }}
        />
      )}
    </Panel>
  );
}

function Connection({ connection: c, bank, reload }: { connection: BankConnection; bank: Bank | undefined; reload: () => Promise<void> }) {
  const { url } = useApp();
  const [open, setOpen] = useState<'' | 'add' | 'keys' | 'end'>('');
  const one = `${url}/bank-connections/${c.id}`;
  const done = async () => {
    setOpen('');
    await reload();
  };
  return (
    <section className="tight" aria-label={c.name}>
      <div className="spread">
        <div>
          <b>{c.name}</b> <Tag tone="warn">Test bank, made-up money</Tag>
          <div className="small muted">
            {c.bankName}, connected by {c.createdBy}
          </div>
        </div>
        <div className="row">
          <button type="button" disabled={c.keysErased} onClick={() => setOpen('add')}>
            Add an account
          </button>
          <button type="button" className="plain" disabled={c.keysErased || !bank} onClick={() => setOpen('keys')}>
            Replace keys
          </button>
          <button type="button" className="plain" onClick={() => setOpen('end')}>
            Disconnect
          </button>
        </div>
      </div>
      {c.keysErased && <p className="strip bad">The keys of this connection were erased. Disconnect it and connect again.</p>}
      {c.canPay && <p className="strip">The bank says these keys could also make payments. SOLVEN never does, but keys that can only read are safer.</p>}
      {c.feeds.length === 0 ? (
        <p className="muted small">No account is read yet. Choose “Add an account”.</p>
      ) : (
        <ul className="plain flush">
          {c.feeds.map((f) => (
            <Feed key={f.id} connectionId={c.id} feed={f} reload={reload} />
          ))}
        </ul>
      )}
      {open === 'add' && <AddAccount connection={c} onClose={() => setOpen('')} />}
      {open === 'keys' && bank && (
        <Dialog title="Replace the keys" onClose={() => setOpen('')}>
          <p className="muted">SOLVEN tries the new keys before it erases the old ones.</p>
          <Form
            label="Replace keys"
            submit={async (v) => {
              await call('PUT', `${one}/keys`, { keys: keysFrom(bank, v) });
              await done();
            }}
          >
            <KeyFields bank={bank} />
          </Form>
        </Dialog>
      )}
      {open === 'end' && (
        <Dialog title={`Disconnect ${c.name}`} onClose={() => setOpen('')}>
          <p className="muted">SOLVEN erases the keys and stops reading. What it read so far stays in your bank statements.</p>
          <Form
            label="Disconnect"
            tone="danger"
            submit={async () => {
              await call('DELETE', one);
              await done();
            }}
          />
        </Dialog>
      )}
    </section>
  );
}

export const FeedState = ({ feed: f }: { feed: BankFeed }) =>
  f.stoppedAt ? <Tag tone="bad">Stopped, needs you</Tag> : f.failingSince ? <Tag tone="warn">Not answering, trying again</Tag> : <Tag tone="good">Reads by itself</Tag>;

function Feed({ connectionId, feed: f, reload }: { connectionId: string; feed: BankFeed; reload: () => Promise<void> }) {
  const { url } = useApp();
  const { busy, message, read } = useReadNow(connectionId, f.id, reload);
  const [stopping, setStopping] = useState(false);
  return (
    <li className="feed">
      <div>
        <a href={`#/statements/${f.ledgerAccountId}`}>{f.ledgerAccount}</a>
        <div className="small muted">from {f.bankAccount}</div>
        {(message || f.note) && <div className="small">{message || f.note}</div>}
      </div>
      <div className="small muted">
        <FeedState feed={f} />
        <div>{f.lastReadAt ? `Last read ${when(f.lastReadAt)}` : 'Not read yet'}</div>
      </div>
      <div className="row">
        <button type="button" disabled={busy} onClick={() => void read()}>
          {busy ? 'Reading…' : 'Read now'}
        </button>
        <button type="button" className="plain" onClick={() => setStopping(true)}>
          Stop
        </button>
      </div>
      {stopping && (
        <Dialog title="Stop reading this account" onClose={() => setStopping(false)}>
          <p className="muted">What was read so far stays. You can add the account again later.</p>
          <Form
            label="Stop reading"
            tone="danger"
            submit={async () => {
              await call('DELETE', `${url}/bank-connections/${connectionId}/feeds/${f.id}`);
              await reload();
            }}
          />
        </Dialog>
      )}
    </li>
  );
}

const keysFrom = (bank: Bank, values: Record<string, string>) => Object.fromEntries(bank.keys.map((k) => [k.id, values[k.id]]));

const KeyFields = ({ bank }: { bank: Bank }) => (
  <>
    <p className="small">
      <a href={bank.help} target="_blank" rel="noreferrer">
        Where to find the keys
      </a>
    </p>
    {bank.keys.map((k) => (
      <Field key={k.id} label={k.label} name={k.id} type="password" autoComplete="off" spellCheck={false} maxLength={2000} />
    ))}
  </>
);

function Connect({ banks, onClose, onDone }: { banks: Bank[]; onClose: () => void; onDone: () => Promise<void> }) {
  const { url } = useApp();
  const [chosen, setChosen] = useState(banks[0]?.id ?? '');
  const bank = banks.find((b) => b.id === chosen);
  if (!bank) return null;
  return (
    <Dialog title="Connect a bank" onClose={onClose}>
      <p className="strip">
        This is a test bank. Its customers and money are made up. The bank publishes test keys for everyone, and using them means that you accept the bank’s terms for developers.
      </p>
      <Form
        label="Try the keys and connect"
        submit={async (v) => {
          await call('POST', `${url}/bank-connections`, { bank: bank.id, name: v.name, keys: keysFrom(bank, v) });
          await onDone();
        }}
      >
        <Select label="Bank" name="bank" value={chosen} options={banks.map((b) => [b.id, b.name])} onChange={(e) => setChosen(e.target.value)} />
        <Field label="Name for this connection" name="name" defaultValue="Test bank" maxLength={100} />
        <KeyFields key={bank.id} bank={bank} />
      </Form>
      <p className="muted small">The keys are tried once, then stored encrypted and never shown again. SOLVEN only reads: it has no way to pay from a bank.</p>
    </Dialog>
  );
}

const NEW = 'new';
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toLocaleDateString('sv');

function AddAccount({ connection: c, onClose }: { connection: BankConnection; onClose: () => void }) {
  const { url } = useApp();
  const found = useLoad<{ accounts: { id: string; name: string; ending: string; readInto: string | null }[] }>(`${url}/bank-connections/${c.id}/accounts`);
  const ledger = useLoad<{ accounts: Account[] }>(`${url}/accounts`);
  const [into, setInto] = useState(NEW);
  const [step, setStep] = useState('');
  const taken = new Set(c.feeds.map((f) => f.ledgerAccountId));
  const fitting = (ledger.data?.accounts ?? []).filter((a) => a.status === 'active' && a.currency === 'TZAR' && (a.type === 'ASSET' || a.type === 'LIABILITY') && !taken.has(a.id));
  const free = (found.data?.accounts ?? []).filter((a) => !a.readInto);
  return (
    <Dialog title="Read a bank account" onClose={onClose}>
      <Loaded from={found} isEmpty={() => free.length === 0} empty="Every account that these keys can see is already read.">
        {() => (
          <Form
            label="Start reading"
            submit={async (v) => {
              try {
                let ledgerAccountId = v.into;
                if (v.into === NEW) {
                  setStep('Opening the ledger account…');
                  ledgerAccountId = (await call<{ id: string }>('POST', `${url}/accounts`, { code: (v.code ?? '').toUpperCase(), name: v.name, type: 'ASSET', currency: 'TZAR' }))
                    .id;
                  // If the next step fails, this account exists already, so the form must not open it twice.
                  await ledger.reload();
                  setInto(ledgerAccountId);
                }
                setStep('Asking the bank…');
                const { id } = await call<{ id: string }>('POST', `${url}/bank-connections/${c.id}/feeds`, { bankAccountId: v.account, ledgerAccountId, startsOn: v.startsOn });
                await call('POST', `${url}/bank-connections/${c.id}/feeds/${id}/read`);
                location.assign(`#/statements/${ledgerAccountId}`);
              } finally {
                setStep('');
              }
            }}
          >
            <Select label="Account at the bank" name="account" options={free.map((a) => [a.id, `${a.name} (${a.ending})`])} />
            <Select
              label="Read into"
              name="into"
              value={into}
              onChange={(e) => setInto(e.target.value)}
              options={[[NEW, 'A new ledger account in test rand'], ...fitting.map((a): [string, string] => [a.id, `${a.name} (${a.currency})`])]}
            />
            {into === NEW && (
              <div className="fields">
                <Field label="Code" name="code" defaultValue="TESTBANK" maxLength={30} />
                <Field label="Name" name="name" defaultValue="Test bank account" maxLength={100} />
              </div>
            )}
            <Field label="From which day" name="startsOn" type="date" defaultValue={daysAgo(60)} min={daysAgo(365)} max={daysAgo(0)} hint="At most a year back." />
            {step && <p className="muted small">{step}</p>}
          </Form>
        )}
      </Loaded>
      <p className="muted small">Test money is kept in its own currency, TZAR, so it can never mix with real rand.</p>
    </Dialog>
  );
}

/** Shown above an account's statements when a bank is read into it. */
export function ReadFromBank({ connection: c, feed: f, reload }: { connection: BankConnection; feed: BankFeed; reload: () => Promise<void> }) {
  const { busy, message, read } = useReadNow(c.id, f.id, reload);
  return (
    <div className={`strip ${f.stoppedAt ? 'bad' : ''}`}>
      <div className="spread">
        <span>
          Read from {c.name} every 4 hours, since {onDay(f.startsOn)}. <FeedState feed={f} />{' '}
          <span className="muted">{f.lastReadAt ? `Last read ${when(f.lastReadAt)}.` : 'Not read yet.'}</span>
        </span>
        <button type="button" disabled={busy} onClick={() => void read()}>
          {busy ? 'Reading…' : 'Read now'}
        </button>
      </div>
      {(message || f.note) && <p className="small">{message || f.note}</p>}
    </div>
  );
}
