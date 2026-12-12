import { createContext, type FormEvent, type ReactNode, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { type Alerts, ApiError, call, type Me, type Money, type Organisation } from './api';

export interface Context {
  me: Me;
  org: Organisation;
  url: string;
  refreshMe: () => Promise<void>;
}
export const AppContext = createContext<Context | null>(null);
export function useApp(): Context {
  const c = useContext(AppContext);
  if (!c) throw new Error('used outside the app');
  return c;
}

type Loading<T> = { data?: T; error?: string; denied?: boolean; reload: () => Promise<void> };

/** One shared list, so that the number in the menu and the page itself can never disagree. */
export const AlertsContext = createContext<Loading<Alerts> | null>(null);
export function useAlerts(): Loading<Alerts> {
  const c = useContext(AlertsContext);
  if (!c) throw new Error('used outside the app');
  return c;
}

/** `everyMs` reads again while the page is being looked at. A failed repeat keeps what is already shown. */
export function useLoad<T>(path: string, everyMs = 0): Loading<T> {
  const [state, set] = useState<{ data?: T; error?: string; denied?: boolean }>({});
  const reload = useCallback(async () => {
    try {
      set({ data: await call<T>('GET', path) });
    } catch (err) {
      set({ error: (err as Error).message, denied: err instanceof ApiError && err.status === 403 });
    }
  }, [path]);
  useEffect(() => {
    void reload();
    if (!everyMs) return;
    const again = async () => {
      if (document.visibilityState !== 'visible') return;
      try {
        const data = await call<T>('GET', path);
        set({ data });
      } catch {
        // Shown the next time someone asks for it.
      }
    };
    const timer = setInterval(() => void again(), everyMs);
    return () => clearInterval(timer);
  }, [reload, everyMs, path]);
  return { ...state, reload };
}

const grouped = (amount: string) => {
  const [whole = '0', part] = amount.replace('-', '').split('.');
  return `${amount.startsWith('-') ? '−' : ''}${whole.replace(/\B(?=(\d{3})+$)/g, ' ')}${part ? `.${part}` : ''}`;
};
/** Formats the exact string from the server; amounts never pass through a JavaScript number. */
export const Amount = ({ value }: { value: Money }) => (
  <span className="num">
    {grouped(value.amount)} <span className="muted small">{value.currency}</span>
  </span>
);
export const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '–');

/** A day without a time, shown as that day wherever the reader is. */
export const onDay = (date: string | null) => (date ? new Date(`${date}T00:00:00`).toLocaleDateString(undefined, { dateStyle: 'medium' }) : '\u2013');
/** Adds exactly, in whole cents. */
export function total(values: Money[], currency: string): Money {
  const minor = values.reduce((sum, v) => sum + BigInt(v.minor), 0n);
  const places = values[0]?.amount.split('.')[1]?.length ?? 2;
  const digits = (minor < 0n ? -minor : minor).toString().padStart(places + 1, '0');
  const at = digits.length - places;
  return { amount: `${minor < 0n ? '-' : ''}${digits.slice(0, at)}${places ? `.${digits.slice(at)}` : ''}`, minor: minor.toString(), currency };
}

const STATES: Record<string, [string, string]> = {
  PROPOSED: ['Proposed', ''],
  HELD: ['On hold: information missing', 'warn'],
  UNDER_REVIEW: ['Needs review', 'warn'],
  AWAITING_APPROVAL: ['Awaiting approval', 'warn'],
  APPROVED: ['Approved, not sent', 'info'],
  BLOCKED: ['Blocked by policy', 'bad'],
  REJECTED: ['Rejected', 'bad'],
  CANCELLED: ['Cancelled', ''],
  EXECUTING: ['Sent, waiting for confirmation', 'info'],
  OUTCOME_UNKNOWN: ['Outcome unknown: do not resend', 'bad'],
  SETTLED: ['Settled', 'good'],
  FAILED: ['Failed', 'bad'],
  BITCOIN_OPEN: ['Waiting for your wallet or the network', 'info'],
  BITCOIN_prepared: ['Ready for you to sign', 'warn'],
  BITCOIN_given_out: ['Waiting for your signature', 'warn'],
  BITCOIN_sent: ['Sent, waiting for confirmations', 'info'],
  BITCOIN_withdrawn: ['Withdrawn', ''],
  matched: ['Matches order', 'good'],
  disputed: ['Disputed', 'bad'],
  cancelled: ['Cancelled', ''],
  draft: ['Draft', 'warn'],
  approved: ['Approved', 'good'],
  active: ['Active', 'good'],
  disabled: ['Disabled', ''],
  closed: ['Closed', ''],
};
export const Badge = ({ state }: { state: string }) => {
  const [text, tone] = STATES[state] ?? [state, ''];
  return <span className={`badge ${tone}`}>{text}</span>;
};
/** A Bitcoin payment that is under way waits for its owner, not for a provider. */
export const stateOf = (t: { state: string; provider: string; bitcoin?: { status: string } | null }) =>
  t.state === 'EXECUTING' && t.provider.startsWith('bitcoin-') ? `BITCOIN_${t.bitcoin?.status ?? 'OPEN'}` : t.state;
export const Tag = ({ tone = '', children }: { tone?: string; children: ReactNode }) => <span className={`badge ${tone}`}>{children}</span>;

export const Page = ({ title, actions, children }: { title: string; actions?: ReactNode; children: ReactNode }) => (
  <div className="stack">
    <div className="spread">
      <h1>{title}</h1>
      <div className="row">{actions}</div>
    </div>
    {children}
  </div>
);

export const Panel = ({ title, actions, flush, children }: { title: string; actions?: ReactNode; flush?: boolean; children: ReactNode }) => (
  <section className="panel">
    <header>
      <h2>{title}</h2>
      {actions && <div className="row">{actions}</div>}
    </header>
    {flush ? <div className="scroll">{children}</div> : <div className="body">{children}</div>}
  </section>
);

/** Shows loading, refusal and emptiness honestly before showing any data. */
export function Loaded<T>({
  from,
  empty,
  isEmpty,
  children,
}: {
  from: { data?: T; error?: string };
  empty?: ReactNode;
  isEmpty?: (d: T) => boolean;
  children: (d: T) => ReactNode;
}) {
  if (from.error) return <p className="empty error">{from.error}</p>;
  if (from.data === undefined) return <p className="empty">Loading…</p>;
  if (isEmpty?.(from.data)) return <div className="empty">{empty}</div>;
  return <>{children(from.data)}</>;
}

export function Dialog({ title, wide, onClose, children }: { title: string; wide?: boolean; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
    return () => d?.close();
  }, []);
  return (
    <dialog
      ref={ref}
      className={wide ? 'wide' : ''}
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      <div>
        <div className="spread">
          <h1>{title}</h1>
          <button type="button" onClick={onClose}>
            Close
          </button>
        </div>
        {children}
      </div>
    </dialog>
  );
}

/** A form that shows its own errors and cannot be submitted twice while it is working. */
export function Form({
  submit,
  label,
  tone = 'primary',
  children,
}: {
  submit: (values: Record<string, string>) => Promise<unknown>;
  label: string;
  tone?: string;
  children?: ReactNode;
}) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const send = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    setBusy(true);
    setError('');
    try {
      await submit(Object.fromEntries([...new FormData(form)].map(([k, v]) => [k, String(v)])));
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form onSubmit={send}>
      {children}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <div className="row">
        <button type="submit" className={tone} disabled={busy}>
          {busy ? 'Working…' : label}
        </button>
      </div>
    </form>
  );
}

export const Field = ({ label, hint, name, ...rest }: { label: string; hint?: string; name: string } & React.InputHTMLAttributes<HTMLInputElement>) => (
  <label>
    {label}
    <input name={name} required autoComplete="off" {...rest} />
    {hint && <span className="hint">{hint}</span>}
  </label>
);
export const Area = ({ label, hint, name, ...rest }: { label: string; hint?: string; name: string } & React.TextareaHTMLAttributes<HTMLTextAreaElement>) => (
  <label>
    {label}
    <textarea className="mono" name={name} required autoComplete="off" spellCheck={false} {...rest} />
    {hint && <span className="hint">{hint}</span>}
  </label>
);
export const Select = ({ label, name, options, ...rest }: { label: string; name: string; options: [string, string][] } & React.SelectHTMLAttributes<HTMLSelectElement>) => (
  <label>
    {label}
    <select name={name} required {...rest}>
      {options.map(([value, text]) => (
        <option key={value} value={value}>
          {text}
        </option>
      ))}
    </select>
  </label>
);

export const CURRENCIES: [string, string][] = ['ZAR', 'USD', 'EUR', 'GBP', 'BTC', 'CHF', 'CAD', 'AUD', 'CNY', 'INR', 'NGN', 'KES', 'JPY', 'KRW', 'KWD', 'BHD']
  .map((c): [string, string] => [c, c])
  .concat([
    ['TBTC', 'TBTC (Bitcoin test coins)'],
    ['TZAR', 'TZAR (test rand, no value)'],
  ]);
export const isBitcoin = (currency: string | undefined) => currency === 'BTC' || currency === 'TBTC';
/** Plain decimal text, accepting spaces as thousands separators. */
export const plain = (amount: string | undefined) => (amount ?? '').replace(/\s/g, '');
