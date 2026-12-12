import { useState } from 'react';
import { call } from '../api';
import { Dialog, Field, Form, Loaded, Page, Panel, Select, useApp, useLoad, when } from '../ui';

const ROLES: [string, string][] = [
  ['approver', 'Approver: approves payments and orders'],
  ['treasurer', 'Treasurer: proposes and sends payments'],
  ['operator', 'Operator: proposes payments, records deliveries'],
  ['auditor', 'Auditor: reads everything, changes nothing'],
  ['viewer', 'Viewer: reads most things'],
  ['admin', 'Admin: everything except owners'],
  ['owner', 'Owner: everything'],
];
interface Member {
  userId: string;
  displayName: string;
  email: string;
  role: string;
  joinedAt: string;
}

export function People() {
  const { url, me } = useApp();
  const members = useLoad<{ members: Member[] }>(`${url}/members`);
  const [inviting, setInviting] = useState(false);
  const [token, setToken] = useState('');
  const [editing, setEditing] = useState<Member>();
  const done = async () => {
    setEditing(undefined);
    await members.reload();
  };
  return (
    <Page
      title="People"
      actions={
        <button
          type="button"
          className="primary"
          onClick={() => {
            setToken('');
            setInviting(true);
          }}
        >
          Invite someone
        </button>
      }
    >
      <Panel title="Members" flush>
        <Loaded from={members}>
          {(d) => (
            <table>
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Email</th>
                  <th>Role</th>
                  <th>Joined</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {d.members.map((m) => (
                  <tr key={m.userId}>
                    <td>{m.displayName}</td>
                    <td className="muted">{m.email}</td>
                    <td>{m.role}</td>
                    <td className="muted">{when(m.joinedAt)}</td>
                    <td>
                      {m.userId !== me.id && (
                        <button type="button" className="plain" onClick={() => setEditing(m)}>
                          Change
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
      {inviting && (
        <Dialog title="Invite someone" onClose={() => setInviting(false)}>
          {token ? (
            <>
              <p>Send this token to them privately. It works once, for 7 days, and only with the address you entered. It will not be shown again.</p>
              <p className="mono strip">{token}</p>
            </>
          ) : (
            <Form label="Create invitation" submit={async (v) => setToken((await call<{ token: string }>('POST', `${url}/invitations`, { email: v.email, role: v.role })).token)}>
              <Field label="Their email" name="email" type="email" />
              <Select label="Role" name="role" options={ROLES} />
            </Form>
          )}
        </Dialog>
      )}
      {editing && (
        <Dialog title={editing.displayName} onClose={() => setEditing(undefined)}>
          <Form
            label="Change role"
            submit={async (v) => {
              await call('PATCH', `${url}/members/${editing.userId}`, { role: v.role });
              await done();
            }}
          >
            <Select label="Role" name="role" defaultValue={editing.role} options={ROLES} />
          </Form>
          <Form
            label="Remove from organisation"
            tone="danger"
            submit={async () => {
              await call('DELETE', `${url}/members/${editing.userId}`);
              await done();
            }}
          />
        </Dialog>
      )}
    </Page>
  );
}
