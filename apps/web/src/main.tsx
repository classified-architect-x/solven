import { StrictMode, useCallback, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { type Alerts as AlertList, ApiError, call, type Me, type Organisation, onStepUp } from './api';
import { Alerts } from './pages/alerts';
import { Bitcoin } from './pages/bitcoin';
import { Ledger } from './pages/ledger';
import { Connections, Overview } from './pages/overview';
import { People } from './pages/people';
import { Recipients } from './pages/recipients';
import { Security } from './pages/security';
import { Settings } from './pages/settings';
import { Statements } from './pages/statements';
import { Supply } from './pages/supply';
import { Transactions } from './pages/transactions';
import './style.css';
import { AlertsContext, AppContext, Dialog, Field, Form, useAlerts, useLoad } from './ui';

const PAGES: [string, string, () => React.ReactNode][] = [
  ['overview', 'Overview', () => <Overview />],
  ['alerts', 'Alerts', () => <Alerts />],
  ['transactions', 'Payments', () => <Transactions />],
  ['ledger', 'Accounts and ledger', () => <Ledger />],
  ['statements', 'Bank statements', () => <Statements />],
  ['recipients', 'Recipients and limits', () => <Recipients />],
  ['supply', 'Supply chain', () => <Supply />],
  ['bitcoin', 'Bitcoin', () => <Bitcoin />],
  ['security', 'Security and audit', () => <Security />],
  ['people', 'People', () => <People />],
  ['connections', 'Connections', () => <Connections />],
  ['settings', 'Your account', () => <Settings />],
];

function Gate({ onIn, pending }: { onIn: () => Promise<void>; pending: boolean }) {
  const [mode, setMode] = useState<'in' | 'new'>('in');
  if (pending) {
    return (
      <div className="gate">
        <div>
          <h1>Enter your code</h1>
          <p className="muted">Open your authenticator app, or use one of your recovery codes.</p>
          <Form
            label="Continue"
            submit={async (v) => {
              await call('POST', '/v1/auth/mfa/verify', { code: v.code });
              await onIn();
            }}
          >
            <Field label="Code" name="code" autoFocus autoComplete="one-time-code" />
          </Form>
          <button
            type="button"
            className="plain"
            onClick={async () => {
              await call('POST', '/v1/auth/sign-out');
              await onIn();
            }}
          >
            Sign in as someone else
          </button>
        </div>
      </div>
    );
  }
  const creating = mode === 'new';
  return (
    <div className="gate">
      <div>
        <div className="tight">
          <span className="brand">SOLVEN</span>
          <h1>{creating ? 'Create your account' : 'Sign in'}</h1>
        </div>
        <Form
          key={mode}
          label={creating ? 'Create account' : 'Sign in'}
          submit={async (v) => {
            if (creating) await call('POST', '/v1/auth/register', { email: v.email, password: v.password, displayName: v.displayName });
            await call('POST', '/v1/auth/sign-in', { email: v.email, password: v.password });
            await onIn();
          }}
        >
          {creating && <Field label="Your name" name="displayName" autoComplete="name" />}
          <Field label="Email" name="email" type="email" autoComplete="username" autoFocus />
          <Field
            label="Password"
            name="password"
            type="password"
            autoComplete={creating ? 'new-password' : 'current-password'}
            {...(creating ? { minLength: 12, hint: 'At least 12 characters. A few unrelated words work well.' } : {})}
          />
        </Form>
        <button type="button" className="plain" onClick={() => setMode(creating ? 'in' : 'new')}>
          {creating ? 'I already have an account' : 'Create an account'}
        </button>
      </div>
    </div>
  );
}

function NoOrganisation({ onDone }: { onDone: () => Promise<void> }) {
  return (
    <div className="gate">
      <div>
        <h1>Set up your organisation</h1>
        <p className="muted">Accounts, payments and people belong to an organisation. You will be its owner.</p>
        <Form
          label="Create organisation"
          submit={async (v) => {
            await call('POST', '/v1/organisations', { name: v.name });
            await onDone();
          }}
        >
          <Field label="Organisation name" name="name" maxLength={120} />
        </Form>
        <p className="muted">Or, if someone invited you:</p>
        <Form
          label="Accept invitation"
          tone=""
          submit={async (v) => {
            await call('POST', '/v1/invitations/accept', { token: v.token });
            await onDone();
          }}
        >
          <Field label="Invitation token" name="token" />
        </Form>
        <button
          type="button"
          className="plain"
          onClick={async () => {
            await call('POST', '/v1/auth/sign-out');
            location.reload();
          }}
        >
          Sign out
        </button>
      </div>
    </div>
  );
}

/** Keeps the alerts fresh while someone is signed in, for the menu and for every page. */
function WithAlerts({ url, children }: { url: string; children: React.ReactNode }) {
  const alerts = useLoad<AlertList>(`${url}/alerts`, 60_000);
  return <AlertsContext.Provider value={alerts}>{children}</AlertsContext.Provider>;
}

function AlertCount() {
  const { data } = useAlerts();
  const count = data?.alerts.length ?? 0;
  const loud = data?.alerts.some((a) => a.severity !== 'info') || data?.tracking.state === 'late' || data?.tracking.sendingFailedSince;
  if (!count && !loud) return null;
  return (
    <span className={`count ${loud ? 'loud' : ''}`}>
      {count || '!'}
      <span className="hidden"> {count === 1 ? 'alert' : 'alerts'}</span>
    </span>
  );
}

/** The page, and for some which record: transactions/<id>, statements/<account> */
const routeFromHash = () => location.hash.replace(/^#\/?/, '') || 'overview';

function App() {
  const [me, setMe] = useState<Me | null>();
  const [orgs, setOrgs] = useState<Organisation[]>();
  const [orgId, setOrgId] = useState('');
  const [route, setRoute] = useState(routeFromHash);
  const [offline, setOffline] = useState('');
  const [codeRequest, setCodeRequest] = useState<{ done: (ok: boolean) => void }>();

  const load = useCallback(async () => {
    try {
      const who = await call<Me>('GET', '/v1/auth/me');
      setMe(who);
      if (!who.mfaPending) setOrgs((await call<{ organisations: Organisation[] }>('GET', '/v1/organisations')).organisations);
      setOffline('');
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) setMe(null);
      else setOffline((err as Error).message);
    }
  }, []);

  useEffect(() => {
    void load();
    onStepUp(() => new Promise((resolve) => setCodeRequest({ done: resolve })));
    const change = () => setRoute(routeFromHash());
    addEventListener('hashchange', change);
    return () => removeEventListener('hashchange', change);
  }, [load]);

  if (offline)
    return (
      <div className="gate">
        <div>
          <h1>SOLVEN is not answering</h1>
          <p className="muted">{offline}</p>
          <button type="button" onClick={() => void load()}>
            Try again
          </button>
        </div>
      </div>
    );
  if (me === undefined)
    return (
      <div className="gate">
        <p className="muted">Loading…</p>
      </div>
    );
  if (me === null || me.mfaPending) return <Gate pending={me?.mfaPending ?? false} onIn={load} />;
  if (!orgs)
    return (
      <div className="gate">
        <p className="muted">Loading…</p>
      </div>
    );
  const org = orgs.find((o) => o.id === orgId) ?? orgs[0];
  if (!org) return <NoOrganisation onDone={load} />;
  const current = PAGES.find(([id]) => id === route.split('/')[0]) ?? (PAGES[0] as (typeof PAGES)[0]);

  return (
    <AppContext.Provider value={{ me, org, url: `/v1/organisations/${org.id}`, refreshMe: load }}>
      <WithAlerts key={org.id} url={`/v1/organisations/${org.id}`}>
        <div className="shell">
          <aside className="side">
            <span className="brand">SOLVEN</span>
            <nav aria-label="Main">
              {PAGES.map(([id, label]) => (
                <a key={id} href={`#/${id}`} aria-current={id === current[0] ? 'page' : undefined}>
                  {label}
                  {id === 'alerts' && <AlertCount />}
                </a>
              ))}
            </nav>
            <div className="foot small muted">
              {orgs.length > 1 ? (
                <select aria-label="Organisation" value={org.id} onChange={(e) => setOrgId(e.target.value)}>
                  {orgs.map((o) => (
                    <option key={o.id} value={o.id}>
                      {o.name}
                    </option>
                  ))}
                </select>
              ) : (
                <span>{org.name}</span>
              )}
              <span>
                {me.displayName}, {org.role}
              </span>
              <button
                type="button"
                onClick={async () => {
                  await call('POST', '/v1/auth/sign-out');
                  location.hash = '';
                  location.reload();
                }}
              >
                Sign out
              </button>
            </div>
          </aside>
          <main className="main">
            <div className="stack">
              {!me.mfaEnabled && (
                <p className="strip">
                  Two-step verification is off, so you cannot approve payments or change anything sensitive. <a href="#/settings">Turn it on</a>
                </p>
              )}
              <div key={`${org.id}/${route}`}>{current[2]()}</div>
            </div>
          </main>
        </div>
        {codeRequest && (
          <Dialog
            title="Confirm it is you"
            onClose={() => {
              codeRequest.done(false);
              setCodeRequest(undefined);
            }}
          >
            <p className="muted">This action needs a fresh code from your authenticator app.</p>
            <Form
              label="Confirm"
              submit={async (v) => {
                await call('POST', '/v1/auth/mfa/verify', { code: v.code });
                codeRequest.done(true);
                setCodeRequest(undefined);
              }}
            >
              <Field label="Code" name="code" autoFocus autoComplete="one-time-code" />
            </Form>
          </Dialog>
        )}
      </WithAlerts>
    </AppContext.Provider>
  );
}

createRoot(document.getElementById('root') as HTMLElement).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
