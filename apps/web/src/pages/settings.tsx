import { useState } from 'react';
import { renderSVG } from 'uqr';
import { call } from '../api';
import { Field, Form, Loaded, Page, Panel, Tag, useApp, useLoad, when } from '../ui';

interface Sessions {
  sessions: { id: string; lastSeenAt: string; ip: string | null; userAgent: string | null; current: boolean }[];
}

function TwoStep() {
  const { me, refreshMe } = useApp();
  const [setup, setSetup] = useState<{ secret: string; uri: string }>();
  const [codes, setCodes] = useState<string[]>();
  const password = <Field label="Your password" name="password" type="password" autoComplete="current-password" />;
  if (codes) {
    return (
      <div className="stack">
        <p>
          Two-step verification is on. <b>Save these recovery codes now.</b> Each works once if you lose your phone, and they will not be shown again.
        </p>
        <p className="mono strip">
          {codes.map((c) => (
            <span key={c}>
              {c}
              <br />
            </span>
          ))}
        </p>
        <div>
          <button
            type="button"
            className="primary"
            onClick={async () => {
              setCodes(undefined);
              await refreshMe();
            }}
          >
            I have saved them
          </button>
        </div>
      </div>
    );
  }
  if (setup) {
    return (
      <div className="stack">
        <p>Scan this with an authenticator app, then enter the code it shows.</p>
        <img className="qr" alt="QR code for your authenticator app" src={`data:image/svg+xml,${encodeURIComponent(renderSVG(setup.uri))}`} />
        <p className="small muted">
          Or type this key: <span className="mono">{setup.secret}</span>
        </p>
        <Form
          label="Turn on"
          submit={async (v) => {
            setCodes((await call<{ recoveryCodes: string[] }>('POST', '/v1/auth/mfa/totp/confirm', { code: v.code })).recoveryCodes);
            setSetup(undefined);
            await refreshMe();
          }}
        >
          <Field label="Code from the app" name="code" inputMode="numeric" autoComplete="one-time-code" />
        </Form>
      </div>
    );
  }
  if (me.mfaEnabled) {
    return (
      <Form
        label="Turn off"
        tone="danger"
        submit={async (v) => {
          await call('DELETE', '/v1/auth/mfa/totp', { password: v.password });
          await refreshMe();
        }}
      >
        <p className="muted">Without it you cannot approve payments or change anything sensitive.</p>
        {password}
      </Form>
    );
  }
  return (
    <Form label="Set up" submit={async (v) => setSetup(await call('POST', '/v1/auth/mfa/totp', { password: v.password }))}>
      <p className="muted">Needed before you can approve payments, add recipients or manage people.</p>
      {password}
    </Form>
  );
}

export function Settings() {
  const { me } = useApp();
  const sessions = useLoad<Sessions>('/v1/auth/sessions');
  const [changed, setChanged] = useState(false);
  return (
    <Page title="Your account">
      <div className="cols">
        <Panel title="Two-step verification" actions={<Tag tone={me.mfaEnabled ? 'good' : 'warn'}>{me.mfaEnabled ? 'On' : 'Off'}</Tag>}>
          <TwoStep />
        </Panel>
        <Panel title="Password">
          <Form
            label="Change password"
            submit={async (v) => {
              await call('POST', '/v1/auth/password', { currentPassword: v.current, newPassword: v.next });
              setChanged(true);
              await sessions.reload();
            }}
          >
            {changed && (
              <p className="notice" role="status">
                Your password was changed, and other devices were signed out.
              </p>
            )}
            <Field label="Current password" name="current" type="password" autoComplete="current-password" />
            <Field label="New password" name="next" type="password" minLength={12} autoComplete="new-password" />
          </Form>
        </Panel>
      </div>
      <Panel title="Where you are signed in" flush>
        <Loaded from={sessions}>
          {(d) => (
            <table>
              <tbody>
                {d.sessions.map((s) => (
                  <tr key={s.id}>
                    <td>{s.userAgent ?? 'Unknown device'}</td>
                    <td className="muted">{s.ip}</td>
                    <td className="muted">{when(s.lastSeenAt)}</td>
                    <td>
                      {s.current ? (
                        <Tag tone="info">This device</Tag>
                      ) : (
                        <button
                          type="button"
                          onClick={async () => {
                            await call('DELETE', `/v1/auth/sessions/${s.id}`);
                            await sessions.reload();
                          }}
                        >
                          Sign out
                        </button>
                      )}
                    </td>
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
