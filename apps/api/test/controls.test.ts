import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { Operator } from '../src/operator.js';
import { PASSWORD, type Person, World } from './support/harness.js';

let w: World;
let op: Operator;
let owner: Person;
let org: string;
let url: string;

beforeAll(async () => {
  w = await World.start();
  op = await Operator.connect(inject('ownerUrl'), 'test');
  owner = await w.person('owner');
  org = await w.organisation(owner);
  url = `/v1/organisations/${org}`;
});
afterAll(async () => {
  await op.close();
  await w.stop();
});

describe('organisation freezes', () => {
  it('freezes, refuses a duplicate, and lifts with a reason', async () => {
    const made = await owner.post(`${url}/freezes`, { scope: 'organisation', reason: 'suspicious payment' });
    expect(made.status).toBe(201);
    expect((await owner.get(`${url}/controls`)).body).toMatchObject({
      organisationFrozen: true,
      executionBlocked: true,
      freezes: [{ scope: 'organisation', reason: 'suspicious payment' }],
    });
    expect((await owner.post(`${url}/freezes`, { scope: 'organisation', reason: 'again' })).code).toBe('ALREADY_FROZEN');
    const lift = `${url}/freezes/${made.body.id}/lift`;
    expect((await owner.post(lift, {})).code).toBe('VALIDATION_FAILED');
    expect((await owner.post(lift, { reason: 'checked, all fine' })).status).toBe(204);
    expect((await owner.post(lift, { reason: 'twice' })).status).toBe(404);
    expect((await owner.get(`${url}/controls`)).body).toMatchObject({ organisationFrozen: false, executionBlocked: false, freezes: [] });
  });

  it('several people freezing at once creates one freeze', async () => {
    const results = await Promise.all([1, 2, 3].map(() => owner.post(`${url}/freezes`, { scope: 'provider', targetId: 'bank-x', reason: 'outage' })));
    expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409]);
  });

  it('needs a target for everything except the whole organisation', async () => {
    expect((await owner.post(`${url}/freezes`, { scope: 'agent', reason: 'no target' })).code).toBe('VALIDATION_FAILED');
    expect((await owner.post(`${url}/freezes`, { scope: 'organisation', targetId: 'x', reason: 'extra target' })).code).toBe('VALIDATION_FAILED');
  });

  it('an operator can freeze without a second factor but cannot unfreeze', async () => {
    const operator = await w.join(owner, org, 'operator', await w.person('operator', { mfa: false }));
    const made = await operator.post(`${url}/freezes`, { scope: 'agent', targetId: 'solven.treasury', reason: 'odd behaviour' });
    expect(made.status).toBe(201);
    expect((await operator.post(`${url}/freezes/${made.body.id}/lift`, { reason: 'never mind' })).code).toBe('PERMISSION_DENIED');
  });

  it('keeps the history of lifted freezes unchanged', async () => {
    const scope = { userId: owner.id, orgId: org };
    const lifted = await w.db.transaction(scope, (tx) => tx.query(`update execution_freezes set lift_reason = 'rewritten' where lifted_at is not null`));
    expect(lifted.rowCount).toBe(0);
    await expect(w.db.transaction(scope, (tx) => tx.query(`update execution_freezes set reason = 'rewritten'`))).rejects.toThrow(/permission denied/);
  });

  it('a suspended organisation can still be viewed and frozen, but not changed', async () => {
    const o = await w.person('susp');
    const id = await w.organisation(o);
    await w.admin.query(`update organisations set status = 'suspended' where id = $1`, [id]);
    expect((await o.get(`/v1/organisations/${id}/members`)).status).toBe(200);
    expect((await o.post(`/v1/organisations/${id}/invitations`, { email: 'z@example.test', role: 'viewer' })).code).toBe('ORGANISATION_SUSPENDED');
    expect((await o.post(`/v1/organisations/${id}/freezes`, { scope: 'organisation', reason: 'precaution' })).status).toBe(201);
  });
});

describe('platform switches', () => {
  it('a platform freeze shows for every organisation', async () => {
    await op.setControls({ globalFreeze: true }, 'drill');
    const during = (await owner.get(`${url}/controls`)).body;
    await op.setControls({ globalFreeze: false }, 'drill over');
    expect(during).toMatchObject({ platform: { globalFreeze: true, readOnly: false }, executionBlocked: true });
  });

  it('read-only mode stops changes but not reading, signing in or freezing', async () => {
    await op.setControls({ readOnly: true }, 'drill');
    try {
      expect((await owner.post('/v1/organisations', { name: 'Blocked' })).code).toBe('READ_ONLY_MODE');
      expect((await w.anonymous().post('/v1/auth/register', { email: 'ro@example.test', password: PASSWORD, displayName: 'x' })).code).toBe('READ_ONLY_MODE');
      expect((await owner.get(`${url}/members`)).status).toBe(200);
      await owner.signIn();
      await owner.stepUp();
      expect((await owner.post(`${url}/freezes`, { scope: 'account', targetId: 'acc-1', reason: 'during incident' })).status).toBe(201);
    } finally {
      await op.setControls({ readOnly: false }, 'drill over');
    }
    expect((await owner.post('/v1/organisations', { name: 'Allowed again' })).status).toBe(201);
  });

  it('treats missing control state as a failure, not as "nothing is frozen"', async () => {
    const { rows } = await w.admin.query('delete from platform_controls returning *');
    try {
      expect((await owner.get(`${url}/controls`)).status).toBe(500);
      expect((await owner.post('/v1/organisations', { name: 'Unknown state' })).status).toBe(500);
    } finally {
      await w.admin.query('insert into platform_controls (changed_by) values ($1)', [rows[0].changed_by]);
    }
  });

  it('an incident freezes everything and signs everyone out', async () => {
    const someone = await w.person('someone', { mfa: false });
    expect(await op.startIncident('drill')).toBeGreaterThan(0);
    const during = await op.controls();
    const status = (await someone.get('/v1/auth/me')).status;
    await op.setControls({ globalFreeze: false, readOnly: false }, 'drill over');
    expect(during).toMatchObject({ globalFreeze: true, readOnly: true });
    expect(status).toBe(401);
  });
});

describe('operator account commands', () => {
  it('creates, disables and enables an account', async () => {
    const email = `made-${Date.now()}@example.test`;
    const signIn = () => c.post('/v1/auth/sign-in', { email, password: PASSWORD });
    const c = w.anonymous();
    await op.createUser(email, 'Made by operator', PASSWORD);
    await expect(op.createUser('w@example.test', 'x', 'short')).rejects.toThrow(/12 characters/);
    expect((await signIn()).status).toBe(200);
    await op.setUserStatus(email, 'disabled', 'left the company');
    expect((await c.get('/v1/auth/me')).status).toBe(401);
    expect((await signIn()).status).toBe(401);
    await op.setUserStatus(email, 'active', 'came back');
    expect((await signIn()).status).toBe(200);
    await expect(op.setUserStatus('nobody@example.test', 'disabled', 'x')).rejects.toThrow(/No account/);
  });

  it('records each operator change on the platform audit chain', async () => {
    const { rows } = await w.admin.query(`select action, actor_id from audit_events where chain = 'platform' and actor_id = 'operator:test'`);
    expect(new Set(rows.map((r) => r.action))).toEqual(
      new Set(['platform.controls_changed', 'platform.incident_started', 'platform.user_created', 'platform.user_disabled', 'platform.user_enabled']),
    );
    expect((await op.verifyAudit()).broken).toEqual([]);
  });
});
