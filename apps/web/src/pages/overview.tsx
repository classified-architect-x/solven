import type { Transaction } from '../api';
import { Amount, Badge, Loaded, Page, Panel, stateOf, Tag, useAlerts, useApp, useLoad, when } from '../ui';
import { Banks } from './banks';

type Counts = Record<
  | 'awaitingApproval'
  | 'underReview'
  | 'readyToExecute'
  | 'unresolved'
  | 'inWallet'
  | 'onHold'
  | 'settled'
  | 'activeFreezes'
  | 'disputedInvoices'
  | 'overdueInvoices'
  | 'draftOrders'
  | 'members'
  | 'accounts',
  number
> & { limitsSet: boolean };

export function Overview() {
  const { url, me } = useApp();
  const counts = useLoad<Counts>(`${url}/overview`);
  const recent = useLoad<{ transactions: Transaction[] }>(`${url}/transactions?limit=8`);
  const c = counts.data;
  const alerts = useAlerts().data?.alerts;
  const steps: [string, string, boolean][] = c
    ? [
        ['Turn on two-step verification', 'settings', me.mfaEnabled],
        ['Open your ledger accounts', 'ledger', c.accounts > 0],
        ['Set payment limits', 'recipients', c.limitsSet],
        ['Invite someone who can approve', 'people', c.members > 1],
      ]
    : [];
  return (
    <Page title="Overview">
      {alerts && alerts.length > 0 && (
        <p className={`strip ${alerts.some((a) => a.severity === 'critical') ? 'bad' : ''}`}>
          {alerts.length === 1 ? alerts[0]?.message : `${alerts.length} things need your attention.`} <a href="#/alerts">Open alerts</a>
        </p>
      )}
      {c && c.unresolved > 0 && (
        <p className="strip bad">
          {c.unresolved} payment{c.unresolved > 1 ? 's have' : ' has'} no confirmed outcome. Check with the provider before paying again. <a href="#/transactions">Open payments</a>
        </p>
      )}
      <Loaded from={counts}>
        {(d) => (
          <div className="tiles">
            {(
              [
                ['Awaiting approval', d.awaitingApproval, 'transactions', 'attention'],
                ['Need review', d.underReview, 'transactions', 'attention'],
                ['Approved, not sent', d.readyToExecute, 'transactions', ''],
                ['Waiting for your wallet', d.inWallet, 'transactions', 'attention'],
                ['Outcome unknown', d.unresolved, 'transactions', 'alarm'],
                ['Disputed invoices', d.disputedInvoices, 'supply', 'attention'],
                ['Overdue invoices', d.overdueInvoices, 'supply', 'alarm'],
                ['Orders to approve', d.draftOrders, 'supply', ''],
                ['Active freezes', d.activeFreezes, 'security', 'alarm'],
              ] as [string, number, string, string][]
            ).map(([label, n, to, tone]) => (
              <a key={label} href={`#/${to}`} className={`tile ${n > 0 ? tone : ''}`}>
                <b>{n}</b>
                <span className="muted">{label}</span>
              </a>
            ))}
          </div>
        )}
      </Loaded>
      {steps.some(([, , done]) => !done) && (
        <Panel title="Getting started">
          <ul className="plain">
            {steps.map(([label, to, done]) => (
              <li key={label} className="row">
                {done ? <Tag tone="good">Done</Tag> : <Tag>To do</Tag>}
                {done ? <span className="muted">{label}</span> : <a href={`#/${to}`}>{label}</a>}
              </li>
            ))}
          </ul>
        </Panel>
      )}
      <Panel title="Latest payments and transfers" flush>
        <Loaded from={recent} isEmpty={(d) => d.transactions.length === 0} empty="Nothing has been proposed yet.">
          {(d) => (
            <table>
              <thead>
                <tr>
                  <th>Reference</th>
                  <th>To</th>
                  <th>Status</th>
                  <th className="num">Amount</th>
                  <th>Proposed</th>
                </tr>
              </thead>
              <tbody>
                {d.transactions.map((t) => (
                  <tr key={t.id}>
                    <td>{t.reference}</td>
                    <td>{t.beneficiary ?? t.destination}</td>
                    <td>
                      <Badge state={stateOf(t)} />
                    </td>
                    <td className="num">
                      <Amount value={t.amount} />
                    </td>
                    <td className="muted">{when(t.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Loaded>
      </Panel>
    </Page>
  );
}

const MODES: Record<string, React.ReactNode> = {
  simulated: <Tag tone="warn">Simulated: no real money moves</Tag>,
  sandbox: <Tag tone="warn">Test coins: no value</Tag>,
  live: <Tag tone="info">View only: payments are switched off</Tag>,
};

export function Connections() {
  const connections = useLoad<{ connections: { id: string; name: string; mode: string }[] }>('/v1/payment-connections');
  const planned: [string, string][] = [
    ['Paying with real bitcoin', 'Built and switched off. It needs independent checks first; see PRODUCTION_READINESS.md.'],
    ['Real bank accounts', 'The test bank works. Real accounts need the checks in PRODUCTION_READINESS.md first.'],
    ['Paying through a bank', 'Planned after reading has proved itself.'],
    ['Other crypto wallets', 'Planned after banks, one network at a time.'],
    ['Stocks and investments', 'Needs a brokerage account with API access.'],
    ['Loans', 'Needs a lender that offers an API.'],
    ['Market prices', 'Needs a data source whose terms allow it.'],
  ];
  return (
    <Page title="Connections">
      <Banks />
      <Panel title="Payments" flush>
        <Loaded from={connections}>
          {(d) => (
            <table>
              <tbody>
                {d.connections.map((c) => (
                  <tr key={c.id}>
                    <td>{c.name}</td>
                    <td>{MODES[c.mode] ?? c.mode}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Loaded>
      </Panel>
      <Panel title="Not connected yet" flush>
        <table>
          <tbody>
            {planned.map(([name, note]) => (
              <tr key={name}>
                <td>{name}</td>
                <td className="muted">{note}</td>
                <td>
                  <Tag>Not built</Tag>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Panel>
    </Page>
  );
}
