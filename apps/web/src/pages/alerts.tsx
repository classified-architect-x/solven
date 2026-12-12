import { useState } from 'react';
import { type Alerts as AlertList, call } from '../api';
import { Loaded, Page, Panel, Tag, useAlerts, useApp, when } from '../ui';

const SEVERITY = { critical: ['Urgent', 'bad'], warning: ['Warning', 'warn'], info: ['Note', 'info'] } as const;

export function Alerts() {
  const alerts = useAlerts();
  return (
    <Page title="Alerts">
      {alerts.data && <Tracking t={alerts.data.tracking} />}
      <Panel title="Needs your attention" flush>
        <Loaded from={alerts} isEmpty={(d) => d.alerts.length === 0} empty="Nothing needs your attention.">
          {(d) => (
            <ul className="plain alerts">
              {d.alerts.map((a) => (
                <AlertRow key={a.id} alert={a} reload={alerts.reload} />
              ))}
            </ul>
          )}
        </Loaded>
      </Panel>
    </Page>
  );
}

function AlertRow({ alert: a, reload }: { alert: AlertList['alerts'][number]; reload: () => Promise<void> }) {
  const { url } = useApp();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [text, tone] = SEVERITY[a.severity];
  const dismiss = async () => {
    setBusy(true);
    setError('');
    try {
      await call('POST', `${url}/alerts/${a.id}/dismiss`);
      await reload();
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };
  return (
    <li>
      <div>
        <Tag tone={tone}>{text}</Tag>
      </div>
      <div>
        {a.message}
        <div className="small muted">
          {when(a.openedAt)}
          {!a.canDismiss && ' · goes away once it is solved'}
        </div>
        {error && <div className="error small">{error}</div>}
      </div>
      <div className="row">
        <a href={`#/${a.link}`}>Open</a>
        {a.canDismiss && (
          <button type="button" className="plain" disabled={busy} onClick={() => void dismiss()}>
            {busy ? 'Working…' : 'Mark as seen'}
          </button>
        )}
      </div>
    </li>
  );
}

/** Silence must never be mistaken for "all is well". */
function Tracking({ t }: { t: AlertList['tracking'] }) {
  const last = t.lastRunAt ? ` It last finished at ${when(t.lastRunAt)}.` : '';
  return (
    <>
      {t.state === 'on' && <p className="muted small">SOLVEN checks open payments and wallets by itself.{last}</p>}
      {t.state === 'late' && (
        <p className="strip bad">
          Automatic tracking is not getting through, so this list may be out of date.{last || ' It has not finished since SOLVEN started.'} Check payments by hand until it is back.
        </p>
      )}
      {t.state === 'paused' && <p className="strip">Automatic tracking is paused, because SOLVEN is in read-only emergency mode.{last}</p>}
      {t.state === 'off' && <p className="strip">Automatic tracking is switched off in this server's settings. Check open payments by hand.</p>}
      {t.sendingFailedSince && <p className="strip bad">Messages to your alert address have not been arriving since {when(t.sendingFailedSince)}.</p>}
    </>
  );
}
