import { PERMISSIONS, ROLE_PERMISSIONS, ROLES } from '@solven/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { investec } from '../src/banks/investec.js';
import { canManageRole, STEP_UP_PERMISSIONS } from '../src/organisations/access.js';
import { type Person, World } from './support/harness.js';

let w: World;
let alice: Person;
let mallory: Person;
let orgA: string;
let orgM: string;
const credential = { kind: 'ai_provider', provider: 'example-ai', label: 'main', secret: 'made-up value for tenant A 1234' };

beforeAll(async () => {
  w = await World.start({ banks: [investec('http://127.0.0.1:1')] });
  alice = await w.person('alice');
  mallory = await w.person('mallory');
  orgA = await w.organisation(alice, 'Alice Ltd');
  orgM = await w.organisation(mallory, 'Mallory Ltd');
});
afterAll(() => w.stop());

describe('one organisation cannot reach another', () => {
  it('every organisation route answers "not found" to an outsider, as for an organisation that does not exist', async () => {
    const id = alice.id;
    const routes: ['GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', string, unknown?][] = [
      ['GET', '/members'],
      ['PATCH', `/members/${id}`, { role: 'viewer' }],
      ['DELETE', `/members/${id}`],
      ['POST', '/invitations', { email: mallory.email, role: 'owner' }],
      ['DELETE', `/invitations/${id}`],
      ['GET', '/controls'],
      ['POST', '/freezes', { scope: 'organisation', reason: 'mischief' }],
      ['POST', `/freezes/${id}/lift`, { reason: 'mischief' }],
      ['GET', '/credentials'],
      ['POST', '/credentials', credential],
      ['PUT', `/credentials/${id}/secret`, { secret: 'replacement-value' }],
      ['DELETE', `/credentials/${id}`],
      ['GET', '/audit'],
      ['GET', '/audit/verification'],
      ['GET', '/overview'],
      ['GET', '/security-events'],
      ['GET', '/accounts'],
      ['POST', '/accounts', { code: 'X1', name: 'x', type: 'ASSET', currency: 'ZAR' }],
      ['POST', `/accounts/${id}/close`],
      ['GET', '/journal'],
      [
        'POST',
        '/journal',
        {
          description: 'x',
          lines: [
            { accountId: id, direction: 'DEBIT', amount: '1' },
            { accountId: id, direction: 'CREDIT', amount: '1' },
          ],
        },
      ],
      ['POST', `/journal/${id}/reverse`, { reason: 'mischief' }],
      ['GET', '/limits'],
      ['PUT', '/limits', { currency: 'ZAR', perTransactionMax: '1', dailyMax: '1', autoApproveMax: '0', dualApprovalMin: '1' }],
      ['GET', '/recipients'],
      ['POST', '/recipients', { name: 'x', country: 'ZA', currency: 'ZAR', accountNumber: '12345678' }],
      ['PUT', `/recipients/${id}/account`, { accountNumber: '12345678' }],
      ['PUT', `/recipients/${id}/status`, { status: 'disabled' }],
      ['GET', '/transactions'],
      ['POST', '/transactions', { kind: 'internal_transfer', sourceAccountId: id, destinationAccountId: id, amount: '1', currency: 'ZAR', reference: 'x' }],
      ['GET', `/transactions/${id}`],
      ['POST', `/transactions/${id}/approve`, {}],
      ['POST', `/transactions/${id}/reject`, { reason: 'mischief' }],
      ['POST', `/transactions/${id}/clear-review`, { reason: 'mischief' }],
      ['POST', `/transactions/${id}/reevaluate`],
      ['POST', `/transactions/${id}/cancel`, { reason: 'mischief' }],
      ['POST', `/transactions/${id}/execute`],
      ['POST', `/transactions/${id}/reconcile`],
      ['POST', `/transactions/${id}/bitcoin/unsigned`],
      ['POST', `/transactions/${id}/bitcoin/signed`, { signed: 'x' }],
      ['POST', `/transactions/${id}/bitcoin/withdraw`],
      ['GET', '/bitcoin/wallets'],
      ['POST', '/bitcoin/wallets', { name: 'x', network: 'signet', descriptor: 'x', ledgerAccountId: id, feeAccountId: id }],
      ['POST', `/bitcoin/wallets/${id}/refresh`],
      ['GET', `/bitcoin/wallets/${id}/receive`],
      ['POST', `/bitcoin/wallets/${id}/archive`],
      ['GET', '/alerts'],
      ['POST', `/alerts/${id}/dismiss`],
      ['GET', '/statements'],
      ['GET', `/accounts/${id}/statement`],
      ['POST', `/accounts/${id}/statement/preview`, { name: 'x', content: 'eA==' }],
      ['POST', `/accounts/${id}/statement/imports`, { name: 'x', content: 'eA==' }],
      ['DELETE', `/accounts/${id}/statement/imports/${id}`],
      ['POST', `/accounts/${id}/statement/matches`, { bankLineIds: ['1'], ledgerLineIds: ['1'] }],
      ['POST', `/accounts/${id}/statement/matches/ready`],
      ['DELETE', `/accounts/${id}/statement/matches/${id}`],
      ['POST', `/accounts/${id}/statement/entries`, { bankLineIds: ['1'], otherAccountId: id }],
      ['DELETE', `/accounts/${id}/statement/imports`],
      ['GET', '/bank-connections'],
      ['POST', '/bank-connections', { bank: 'investec', name: 'x', keys: { clientId: 'x' } }],
      ['PUT', `/bank-connections/${id}/keys`, { keys: { clientId: 'x' } }],
      ['DELETE', `/bank-connections/${id}`],
      ['GET', `/bank-connections/${id}/accounts`],
      ['POST', `/bank-connections/${id}/feeds`, { bankAccountId: 'x', ledgerAccountId: id, startsOn: new Date().toISOString().slice(0, 10) }],
      ['DELETE', `/bank-connections/${id}/feeds/${id}`],
      ['POST', `/bank-connections/${id}/feeds/${id}/read`],
      ['GET', '/supply'],
      ['POST', '/supply/orders', { supplierId: id, number: '1', currency: 'ZAR', lines: [{ description: 'x', quantity: 1, unitPrice: '1' }] }],
      ['POST', `/supply/orders/${id}/decision`, { decision: 'approve' }],
      ['POST', `/supply/orders/${id}/deliveries`, { lines: [{ orderLineId: id, quantity: 1 }] }],
      ['POST', `/supply/orders/${id}/invoices`, { number: '1', currency: 'ZAR', total: '1', lines: [{ orderLineId: id, quantity: 1, unitPrice: '1' }] }],
      ['POST', `/supply/invoices/${id}/match`],
      ['POST', `/supply/invoices/${id}/cancel`],
      ['POST', `/supply/invoices/${id}/pay`, { sourceAccountId: id, destinationAccountId: id }],
    ];
    // If someone adds an organisation route, this test must be extended too.
    const documented = Object.entries((await w.anonymous().get('/openapi.json')).body.paths as Record<string, object>)
      .filter(([p]) => p.includes('{orgId}'))
      .reduce((n, [, methods]) => n + Object.keys(methods).length, 0);
    expect(routes).toHaveLength(documented);
    const nowhere = '00000000-0000-4000-8000-000000000000';
    for (const [method, path, body] of routes) {
      const real = await mallory.send(method, `/v1/organisations/${orgA}${path}`, body, { 'idempotency-key': 'outsider-1' });
      const missing = await mallory.send(method, `/v1/organisations/${nowhere}${path}`, body, { 'idempotency-key': 'outsider-1' });
      expect([real.status, real.body.error.message], `${method} ${path}`).toEqual([404, missing.body.error.message]);
    }
  });

  it('cannot use its own organisation to touch another’s records', async () => {
    const created = await alice.post(`/v1/organisations/${orgA}/credentials`, credential);
    expect(created.status).toBe(201);
    expect((await mallory.delete(`/v1/organisations/${orgM}/credentials/${created.body.id}`)).status).toBe(404);
    expect((await mallory.delete(`/v1/organisations/${orgM}/members/${alice.id}`)).status).toBe(404);
    expect((await alice.get(`/v1/organisations/${orgA}/credentials`)).body.credentials).toHaveLength(1);
  });

  it('lists only your own organisations', async () => {
    const mine = (await mallory.get('/v1/organisations')).body.organisations.map((o: { id: string }) => o.id);
    expect(mine).toEqual([orgM]);
  });
});

describe('the database enforces isolation by itself', () => {
  const tables = [
    'organisations',
    'organisation_members',
    'organisation_invitations',
    'encrypted_credentials',
    'execution_freezes',
    'audit_events',
    'users',
    'sessions',
    'user_totp',
    'recovery_codes',
    'security_events',
  ];

  it('shows nothing at all when no scope is set', async () => {
    for (const table of tables) {
      const { rows } = await w.db.transaction({}, (tx) => tx.query(`select count(*)::int as n from ${table}`));
      expect(rows[0].n, table).toBe(0);
    }
  });

  it('guards every table that belongs to an organisation, also ones added later', async () => {
    const { rows } = await w.admin.query<{ name: string; guarded: boolean }>(
      `select c.relname as name, c.relrowsecurity and exists (select 1 from pg_policy p where p.polrelid = c.oid) as guarded
       from pg_class c join pg_namespace n on n.oid = c.relnamespace join pg_attribute a on a.attrelid = c.oid and a.attname = 'org_id' and not a.attisdropped
       where n.nspname = 'public' and c.relkind = 'r'`,
    );
    expect(rows.length).toBeGreaterThan(25);
    expect(rows.filter((r) => !r.guarded)).toEqual([]);
    for (const { name } of rows) {
      const unscoped = await w.db
        .transaction({}, (tx) => tx.query(`select 1 from ${name} limit 1`))
        .then(
          (r) => r.rowCount,
          (err: Error) => err.message,
        );
      expect([name, unscoped]).toEqual([name, expect.toBeOneOf([0, expect.stringMatching(/permission denied/)])]);
    }
  });

  it('a query with no tenant filter still returns one tenant only', async () => {
    await w.db.transaction({ userId: mallory.id, orgId: orgM }, async (tx) => {
      for (const table of ['organisation_members', 'organisation_invitations', 'encrypted_credentials', 'execution_freezes', 'audit_events']) {
        const { rows } = await tx.query(`select distinct org_id from ${table}`);
        expect(
          rows.every((r) => r.org_id === orgM),
          table,
        ).toBe(true);
      }
      expect((await tx.query('select id from users')).rows.map((r) => r.id)).toEqual([mallory.id]);
      expect((await tx.query('update encrypted_credentials set hint = $1', ['x'])).rowCount).toBe(0);
    });
  });

  it('refuses to write a row into another organisation', async () => {
    const attempt = w.db.transaction({ userId: mallory.id, orgId: orgM }, (tx) =>
      tx.query(`insert into organisation_members (org_id, user_id, role, added_by) values ($1, $2, 'owner', $2)`, [orgA, mallory.id]),
    );
    await expect(attempt).rejects.toThrow(/row-level security/);
  });

  it('does not carry a scope from one transaction to the next on the same connection', async () => {
    await Promise.all(
      Array.from({ length: 30 }, (_, i) =>
        i % 2
          ? w.db.transaction({ userId: alice.id, orgId: orgA }, (tx) => tx.query('select 1'))
          : w.db.transaction({}, async (tx) => {
              expect((await tx.query('select count(*)::int as n from audit_events')).rows[0].n).toBe(0);
            }),
      ),
    );
  });

  it('gives the API role no way to remove protection or raise its own rights', async () => {
    for (const sql of [
      'alter table organisations disable row level security',
      'drop policy members_tenant on organisation_members',
      'create table t (i int)',
      'set role solven_owner',
      `alter role solven_app bypassrls`,
      'update platform_controls set global_freeze = false',
      'delete from audit_events',
      'update audit_events set action = $$a.b$$',
      'truncate audit_events',
      'delete from users',
      'update users set email = $$a@b.c$$',
      'delete from security_events',
      'alter table audit_events disable trigger all',
    ]) {
      await expect(
        w.db.transaction({ orgId: orgA, auth: true }, (tx) => tx.query(sql)),
        sql,
      ).rejects.toThrow(/permission denied|must be owner|append-only/);
    }
  });

  it('every table with tenant or personal data has row-level security', async () => {
    const { rows } = await w.admin.query(`select relname from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r' and not relrowsecurity order by 1`);
    expect(rows.map((r) => r.relname)).toEqual(['alert_kinds', 'platform_controls', 'schema_migrations', 'tracker_status', 'transaction_transitions']);
  });

  it('refuses to start with a privileged connection', async () => {
    const { Database } = await import('../src/db.js');
    const { inject } = await import('vitest');
    for (const url of [inject('ownerUrl'), inject('adminUrl')]) {
      const db = new Database(url);
      await expect(db.assertLeastPrivilege()).rejects.toThrow(/solven_app/);
      await db.close();
    }
    await expect(w.db.assertLeastPrivilege()).resolves.toBeUndefined();
  });
});

describe('roles', () => {
  it('database roles match the roles defined in code', async () => {
    const { rows } = await w.admin.query(
      `select pg_get_constraintdef(oid) as def from pg_constraint where conname in ('organisation_members_role_check', 'organisation_invitations_role_check')`,
    );
    expect(rows).toHaveLength(2);
    for (const r of rows) expect([...r.def.matchAll(/'([a-z]+)'/g)].map((m: RegExpMatchArray) => m[1]).sort()).toEqual([...ROLES].sort());
  });

  it('nobody can hand out a permission they do not hold', () => {
    for (const actorRole of ROLES)
      for (const role of ROLES) {
        const actor = { userId: 'u', role: actorRole, permissions: ROLE_PERMISSIONS[actorRole] };
        if (canManageRole(actor, role)) for (const p of ROLE_PERMISSIONS[role]) expect(actor.permissions.has(p), `${actorRole} -> ${role}: ${p}`).toBe(true);
      }
    expect(canManageRole({ userId: 'u', role: 'admin', permissions: ROLE_PERMISSIONS.admin }, 'owner')).toBe(false);
    expect(canManageRole({ userId: 'u', role: 'admin', permissions: ROLE_PERMISSIONS.admin }, 'admin')).toBe(false);
  });

  it('every permission that grants authority needs a fresh second factor', () => {
    expect(PERMISSIONS.filter((p) => /:(manage|approve|unfreeze)$/.test(p) && !STEP_UP_PERMISSIONS.has(p))).toEqual(['supply:manage', 'alerts:manage']);
    // Dismissing a critical alert does ask for one; see alerts.test.ts.
  });

  it('a viewer can read but not act, and the refusal is recorded', async () => {
    const viewer = await w.join(alice, orgA, 'viewer');
    expect((await viewer.get(`/v1/organisations/${orgA}/members`)).status).toBe(200);
    for (const res of [
      await viewer.get(`/v1/organisations/${orgA}/audit`),
      await viewer.get(`/v1/organisations/${orgA}/credentials`),
      await viewer.post(`/v1/organisations/${orgA}/freezes`, { scope: 'organisation', reason: 'testing' }),
      await viewer.post(`/v1/organisations/${orgA}/invitations`, { email: 'x@example.test', role: 'viewer' }),
    ])
      expect(res.code).toBe('PERMISSION_DENIED');
    const { rows } = await w.admin.query(`select count(*)::int as n from security_events where user_id = $1 and type = 'access.denied'`, [viewer.id]);
    expect(rows[0].n).toBe(4);
  });

  it('an admin cannot create, change or remove owners and admins', async () => {
    const admin = await w.join(alice, orgA, 'admin');
    const viewer = await w.join(alice, orgA, 'viewer');
    const url = `/v1/organisations/${orgA}`;
    for (const role of ['owner', 'admin']) {
      expect((await admin.post(`${url}/invitations`, { email: `${role}@example.test`, role })).code).toBe('ROLE_NOT_ALLOWED');
      expect((await admin.patch(`${url}/members/${viewer.id}`, { role })).code).toBe('ROLE_NOT_ALLOWED');
    }
    expect((await admin.patch(`${url}/members/${alice.id}`, { role: 'viewer' })).code).toBe('ROLE_NOT_ALLOWED');
    expect((await admin.delete(`${url}/members/${alice.id}`)).code).toBe('ROLE_NOT_ALLOWED');
    expect((await admin.patch(`${url}/members/${admin.id}`, { role: 'owner' })).code).toBe('CANNOT_CHANGE_SELF');
    expect((await admin.patch(`${url}/members/${viewer.id}`, { role: 'operator' })).status).toBe(204);
  });

  it('managing members needs two-step verification, entered recently', async () => {
    const newcomer = await w.person('newcomer', { mfa: false });
    const org = await w.organisation(newcomer);
    const invite = () => newcomer.post(`/v1/organisations/${org}/invitations`, { email: 'friend@example.test', role: 'viewer' });
    expect((await invite()).code).toBe('MFA_ENROLMENT_REQUIRED');
    await newcomer.enableMfa();
    w.advance(11 * 60);
    expect((await invite()).code).toBe('MFA_STEP_UP_REQUIRED');
    await newcomer.stepUp();
    expect((await invite()).status).toBe(201);
    await alice.stepUp();
    await mallory.stepUp();
  });

  it('two owners removing each other at once cannot leave an organisation without one', async () => {
    const a = await w.person('owner-a');
    const org = await w.organisation(a);
    const b = await w.join(a, org, 'owner');
    const results = await Promise.all([a.delete(`/v1/organisations/${org}/members/${b.id}`), b.delete(`/v1/organisations/${org}/members/${a.id}`)]);
    const { rows } = await w.admin.query(`select count(*)::int as n from organisation_members where org_id = $1 and role = 'owner'`, [org]);
    expect(rows[0].n).toBe(1);
    expect(results.filter((r) => r.status === 204)).toHaveLength(1);
  });
});

describe('the database keeps every organisation owned', () => {
  it('when two owners are removed at the same moment, with no help from the application', async () => {
    const a = await w.person('raw-a');
    const org = await w.organisation(a);
    const b = await w.join(a, org, 'owner');
    // Hold both transactions open until each has made its change, then commit together.
    let arrived = 0;
    let release = () => {};
    const bothChanged = new Promise<void>((resolve) => {
      release = resolve;
    });
    const results = await Promise.allSettled(
      [a, b].map((victim) =>
        w.db.transaction({ userId: victim.id, orgId: org }, async (tx) => {
          await tx.query('delete from organisation_members where org_id = $1 and user_id = $2', [org, victim.id]);
          if (++arrived === 2) release();
          await bothChanged;
        }),
      ),
    );
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    const { rows } = await w.admin.query(`select count(*)::int as n from organisation_members where org_id = $1 and role = 'owner'`, [org]);
    expect(rows[0].n).toBe(1);
  });
});

describe('invitations', () => {
  it('work only for the invited address, once, and not after being revoked or expiring', async () => {
    const guest = await w.person('guest', { mfa: false });
    const url = `/v1/organisations/${orgA}/invitations`;
    const first = (await alice.post(url, { email: guest.email, role: 'viewer' })).body;
    expect((await mallory.post('/v1/invitations/accept', { token: first.token })).code).toBe('INVITATION_NOT_VALID');
    expect((await alice.post(url, { email: guest.email, role: 'viewer' })).code).toBe('INVITATION_EXISTS');
    expect((await alice.delete(`${url}/${first.id}`)).status).toBe(204);
    expect((await guest.post('/v1/invitations/accept', { token: first.token })).code).toBe('INVITATION_NOT_VALID');

    const second = (await alice.post(url, { email: guest.email, role: 'viewer' })).body;
    await w.admin.query(`update organisation_invitations set expires_at = now() - interval '1 second' where id = $1`, [second.id]);
    expect((await guest.post('/v1/invitations/accept', { token: second.token })).code).toBe('INVITATION_NOT_VALID');

    const third = (await alice.post(url, { email: guest.email, role: 'viewer' })).body;
    expect((await guest.post('/v1/invitations/accept', { token: third.token })).body).toEqual({ organisationId: orgA, role: 'viewer' });
    expect((await guest.post('/v1/invitations/accept', { token: third.token })).code).toBe('INVITATION_NOT_VALID');
  });

  it('stop working when the person who sent them loses their role', async () => {
    const admin = await w.join(alice, orgA, 'admin');
    const friend = await w.person('friend', { mfa: false });
    const { token } = (await admin.post(`/v1/organisations/${orgA}/invitations`, { email: friend.email, role: 'treasurer' })).body;
    expect((await alice.delete(`/v1/organisations/${orgA}/members/${admin.id}`)).status).toBe(204);
    expect((await admin.get(`/v1/organisations/${orgA}/members`)).status).toBe(404);
    expect((await friend.post('/v1/invitations/accept', { token })).code).toBe('INVITATION_NOT_VALID');
  });
});
