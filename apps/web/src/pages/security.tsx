import { useState } from 'react';
import { call } from '../api';
import { Dialog, Field, Form, Loaded, Page, Panel, Select, Tag, useApp, useLoad, when } from '../ui';

interface Freeze {
  id: string;
  scope: string;
  targetId: string | null;
  reason: string;
  activatedAt: string;
}
interface Controls {
  platform: { globalFreeze: boolean; readOnly: boolean };
  organisationFrozen: boolean;
  freezes: Freeze[];
}
interface Trail {
  events: { seq: number; occurredAt: string; actorId: string; action: string; detail: Record<string, unknown> }[];
}
interface Signals {
  events: { id: string; at: string; severity: string; type: string; who: string | null }[];
}

export function Security() {
  const { url } = useApp();
  const controls = useLoad<Controls>(`${url}/controls`);
  const signals = useLoad<Signals>(`${url}/security-events`);
  const trail = useLoad<Trail>(`${url}/audit?limit=50`);
  const people = useLoad<{ members: { userId: string; displayName: string }[] }>(`${url}/members`);
  const [freezing, setFreezing] = useState(false);
  const [scope, setScope] = useState('organisation');
  const [lifting, setLifting] = useState<Freeze>();
  const [verified, setVerified] = useState('');
  const name = (id: string) => people.data?.members.find((m) => m.userId === id)?.displayName ?? 'Former member';
  const verify = async () => {
    const v = await call<{ intact: boolean; events: number }>('GET', `${url}/audit/verification`);
    setVerified(v.intact ? `All ${v.events} events are intact` : 'The trail has been altered. Contact the operator.');
  };
  return (
    <Page
      title="Security and audit"
      actions={
        <button type="button" className="danger" onClick={() => setFreezing(true)}>
          Freeze payments
        </button>
      }
    >
      <Panel title="Emergency controls" flush>
        <Loaded from={controls}>
          {(c) => (
            <table>
              <tbody>
                <tr>
                  <td>Whole platform</td>
                  <td>
                    {c.platform.globalFreeze ? (
                      <Tag tone="bad">Frozen by the operator</Tag>
                    ) : c.platform.readOnly ? (
                      <Tag tone="bad">Read-only</Tag>
                    ) : (
                      <Tag tone="good">Running</Tag>
                    )}
                  </td>
                  <td />
                </tr>
                <tr>
                  <td>This organisation</td>
                  <td>{c.organisationFrozen ? <Tag tone="bad">Frozen</Tag> : <Tag tone="good">Running</Tag>}</td>
                  <td />
                </tr>
                {c.freezes.map((f) => (
                  <tr key={f.id}>
                    <td>
                      {f.scope} <span className="mono">{f.targetId}</span>
                      <div className="muted small">
                        {f.reason} · {when(f.activatedAt)}
                      </div>
                    </td>
                    <td>
                      <Tag tone="bad">Frozen</Tag>
                    </td>
                    <td>
                      <button type="button" onClick={() => setLifting(f)}>
                        Lift
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Loaded>
      </Panel>
      <Panel title="Security events" flush>
        <Loaded from={signals} isEmpty={(d) => d.events.length === 0} empty="Nothing unusual has been recorded for this organisation.">
          {(d) => (
            <table>
              <tbody>
                {d.events.map((e) => (
                  <tr key={e.id}>
                    <td className="muted small">{when(e.at)}</td>
                    <td>
                      <Tag tone={e.severity === 'critical' ? 'bad' : e.severity === 'warning' ? 'warn' : ''}>{e.severity}</Tag>
                    </td>
                    <td className="mono">{e.type}</td>
                    <td>{e.who}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Loaded>
      </Panel>
      <Panel
        title="Audit trail"
        flush
        actions={
          <>
            <span className="small muted" role="status">
              {verified}
            </span>
            <button type="button" disabled={!trail.data} onClick={() => void verify()}>
              Check for tampering
            </button>
          </>
        }
      >
        <Loaded from={trail} isEmpty={(d) => d.events.length === 0} empty="Nothing recorded yet.">
          {(d) => (
            <table>
              <thead>
                <tr>
                  <th>No.</th>
                  <th>When</th>
                  <th>Who</th>
                  <th>What</th>
                  <th>Detail</th>
                </tr>
              </thead>
              <tbody>
                {d.events.map((e) => (
                  <tr key={e.seq}>
                    <td className="num">{e.seq}</td>
                    <td className="muted small">{when(e.occurredAt)}</td>
                    <td>{name(e.actorId)}</td>
                    <td className="mono">{e.action}</td>
                    <td className="mono muted">{Object.keys(e.detail).length ? JSON.stringify(e.detail) : ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Loaded>
      </Panel>
      {freezing && (
        <Dialog title="Freeze payments" onClose={() => setFreezing(false)}>
          <Form
            label="Freeze now"
            tone="danger"
            submit={async (v) => {
              await call('POST', `${url}/freezes`, { scope: v.scope, ...(v.scope === 'organisation' ? {} : { targetId: v.target }), reason: v.reason });
              setFreezing(false);
              await controls.reload();
            }}
          >
            <Select
              label="What should stop?"
              name="scope"
              value={scope}
              onChange={(e) => setScope(e.target.value)}
              options={[
                ['organisation', 'Every payment in this organisation'],
                ['provider', 'One payment connection'],
              ]}
            />
            {scope === 'provider' && <Field label="Connection" name="target" defaultValue="simulator" />}
            <Field label="Reason" name="reason" minLength={3} />
          </Form>
        </Dialog>
      )}
      {lifting && (
        <Dialog title="Lift this freeze" onClose={() => setLifting(undefined)}>
          <Form
            label="Lift freeze"
            submit={async (v) => {
              await call('POST', `${url}/freezes/${lifting.id}/lift`, { reason: v.reason });
              setLifting(undefined);
              await controls.reload();
            }}
          >
            <p className="muted">It was frozen because: {lifting.reason}</p>
            <Field label="Why is it safe now?" name="reason" minLength={3} />
          </Form>
        </Dialog>
      )}
    </Page>
  );
}
