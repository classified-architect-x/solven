import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { alertText } from '../src/alert-sender.js';
import { ConfigError, loadConfig } from '../src/config.js';
import { Business, ok } from './support/business.js';
import { type Person, World } from './support/harness.js';

let w: World;
let c: Business;
beforeAll(async () => {
  w = await World.start();
  c = await Business.open(w);
});
afterAll(() => w.stop());

const round = (world = w) => world.app.tracker.runOnce();
const alerts = async (p: Person, url = c.url) => ok(await p.get(`${url}/alerts`)).alerts as { id: string; kind: string; severity: string; message: string; canDismiss: boolean }[];
const critical = (type: string, user: Person | null, org: string | null) =>
  w.admin.query(`insert into security_events (severity, type, user_id, org_id) values ('critical', $1, $2, $3)`, [type, user?.id ?? null, org]);

describe('alerts inside SOLVEN', () => {
  it('appear for a payment with no clear outcome and leave when it is cleared up', async () => {
    const id = await c.approved(c.payment(await c.recipient('0003')));
    expect(ok(await c.act(id, 'execute', c.treasurer)).state).toBe('OUTCOME_UNKNOWN');
    await w.admin.query(`update transactions set next_check_at = now() + interval '1 hour' where id = $1`, [id]);
    await round();
    const [alert] = await alerts(c.treasurer);
    expect(alert).toMatchObject({ kind: 'payment_outcome_unknown', severity: 'critical', canDismiss: false, message: expect.stringMatching(/Do not pay it again/) });
    expect((await c.treasurer.post(`${c.url}/alerts/${alert?.id}/dismiss`)).code).toBe('ALERT_STILL_TRUE');
    await expect(w.admin.query('update alerts set closed_at = now(), closed_by = $2 where id = $1', [alert?.id, c.owner.id])).rejects.toThrow(/closes when its cause is gone/);
    ok(await c.act(id, 'reconcile', c.treasurer)); // a person pressed the button, so there is no news to tell
    await round();
    expect(await alerts(c.treasurer)).toEqual([]);
  });

  it('remind about a decision that has been waiting for more than a day, at each stage', async () => {
    const { id } = ok(await c.payment(await c.recipient(), '700.00'));
    await round();
    expect(await alerts(c.approver)).toEqual([]);
    await w.admin.query(`update transactions set created_at = now() - interval '2 days' where id = $1`, [id]);
    await round();
    expect((await alerts(c.approver))[0]?.message).toMatch(/waiting more than a day/);
    if ((await c.state(id)) === 'UNDER_REVIEW') ok(await c.act(id, 'clear-review', c.approver, { reason: 'Expected' }));
    ok(await c.act(id, 'approve', c.approver, {}));
    expect((await alerts(c.approver))[0]?.message).toMatch(/approved more than a day ago but not sent/);
    ok(await c.act(id, 'cancel', c.treasurer, { reason: 'Not needed' }));
    await round();
    expect(await alerts(c.approver)).toEqual([]);
  });

  it('about security go only to those who may read the audit trail, and can be marked as seen', async () => {
    await critical('access.role_escalation_refused', c.treasurer, c.org);
    await round();
    await round();
    expect(await alerts(c.treasurer)).toEqual([]);
    const [alert, ...more] = await alerts(c.owner);
    expect(more).toEqual([]);
    expect(alert).toMatchObject({ kind: 'security_event', severity: 'critical', canDismiss: true, message: expect.stringMatching(/^treasurer tried to give or change a role/) });
    const dismiss = (p: Person) => p.post(`${c.url}/alerts/${alert?.id}/dismiss`);
    expect((await dismiss(c.treasurer)).status).toBe(404);
    c.owner.autoStepUp = false;
    w.advance(11 * 60);
    expect((await dismiss(c.owner)).code).toBe('MFA_STEP_UP_REQUIRED');
    c.owner.autoStepUp = true;
    expect((await dismiss(c.owner)).status).toBe(204);
    expect((await dismiss(c.owner)).status).toBe(404);
    await round();
    expect(await alerts(c.owner)).toEqual([]); // the same event does not come back
    expect(ok(await c.owner.get(`${c.url}/audit?limit=1`)).events[0]).toMatchObject({ action: 'alert.dismissed', detail: { kind: 'security_event' } });
    await critical('access.role_escalation_refused', c.treasurer, c.org);
    await round();
    expect(await alerts(c.owner)).toHaveLength(1); // but a new one does
    await expect(w.admin.query('update alerts set closed_at = null where id = $1', [alert?.id])).rejects.toThrow(/stays closed/);
    await expect(w.admin.query('delete from alerts')).rejects.toThrow(/append-only/);
  });

  it("about someone's own account reach every organisation they belong to, and no other", async () => {
    const [mine, other] = [await Business.open(w), await Business.open(w)];
    for (let i = 0; i < 5; i++) await critical('auth.account_paused', mine.treasurer, null);
    await round();
    expect((await alerts(mine.owner, mine.url)).map((x) => x.message)).toEqual([expect.stringMatching(/Too many wrong passwords or codes were tried on the account of treasurer/)]);
    expect(await alerts(other.owner, other.url)).toEqual([]);
    expect((await other.owner.get(`${mine.url}/alerts`)).status).toBe(404);
  });

  it('say plainly whether tracking is running', async () => {
    const on = await World.start({ config: { tracking: true } });
    try {
      const p = await on.person();
      const org = await on.organisation(p);
      const tracking = async () => ok(await p.get(`/v1/organisations/${org}/alerts`)).tracking.state;
      await round(on);
      expect(await tracking()).toBe('on');
      expect(ok(await on.anonymous().get('/health/ready'))).toEqual({ status: 'ready', database: 'ok', tracking: 'on' });
      await on.admin.query(`update tracker_status set last_run_at = now() - interval '11 minutes'`);
      expect(await tracking()).toBe('late');
      expect((await on.anonymous().get('/health/ready')).body).toMatchObject({ status: 'ready', tracking: 'late' });
      await on.admin.query('update platform_controls set read_only = true');
      await round(on);
      const paused = await tracking();
      await on.admin.query('update platform_controls set read_only = false');
      expect([paused, await tracking()]).toEqual(['paused', 'late']);
    } finally {
      await on.stop();
    }
    expect(ok(await c.owner.get(`${c.url}/alerts`)).tracking.state).toBe('off');
  });
});

describe('a running server', () => {
  it('starts tracking by itself, catches up at once, and stops cleanly', async () => {
    const id = await c.approved(c.payment(await c.recipient('0003'), '50.00'));
    ok(await c.act(id, 'execute', c.treasurer));
    await w.admin.query('update transactions set next_check_at = now() where id = $1', [id]);
    const server = await World.start({ config: { tracking: true } });
    await server.app.listen({ port: 0, host: '127.0.0.1' });
    for (let i = 0; i < 100 && (await c.state(id)) !== 'SETTLED'; i++) await new Promise((r) => setTimeout(r, 100));
    expect(await c.state(id)).toBe('SETTLED');
    await server.stop();
    await w.admin.query('update tracker_status set last_run_at = null');
    await new Promise((r) => setTimeout(r, 1_500));
    expect((await w.admin.query('select last_run_at from tracker_status')).rows[0].last_run_at).toBeNull();
  });
});

describe('messages outside SOLVEN', () => {
  const receiver = async () => {
    const got: { text: string; title: unknown; priority: unknown }[] = [];
    let status = 200;
    const server = createServer(async (req: IncomingMessage, res) => {
      let text = '';
      for await (const part of req) text += part;
      if (status === 200 && req.method === 'POST') got.push({ text, title: req.headers.title, priority: req.headers.priority });
      // Following the redirect would look like success, although the message never arrived.
      if (req.url === '/elsewhere') res.writeHead(200).end();
      else res.writeHead(status, status === 302 ? { location: '/elsewhere' } : {}).end();
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/secret-topic`;
    const answer = (s: number) => {
      status = s;
    };
    return { url, got, answer, close: () => server.close() };
  };

  it('arrive once, say how many and how urgent, and give nothing away', async () => {
    const r = await receiver();
    const out = await World.start({ config: { alertUrl: r.url } });
    try {
      const d = await Business.open(out);
      const id = await d.approved(d.payment(await d.recipient('0003'), '321.00'));
      ok(await d.act(id, 'execute', d.treasurer));
      await out.admin.query(`update transactions set next_check_at = now() + interval '1 hour' where id = $1`, [id]);
      await round(); // another copy, without an address, opens the alert
      await out.admin.query('update alerts set sent_at = now() where org_id <> $1', [d.org]);
      const failing = async () => ok(await d.owner.get(`${d.url}/alerts`)).tracking.sendingFailedSince;
      for (const status of [500, 302]) {
        r.answer(status);
        await round(out);
        expect([r.got, (await failing()) !== null]).toEqual([[], true]);
        await out.admin.query('update alerts set send_after = now()');
      }
      r.answer(200);
      await round(out);
      await round(out);
      expect(r.got).toEqual([{ text: 'One thing needs your attention, urgently. Open SOLVEN to see what.', title: 'SOLVEN', priority: 'high' }]);
      expect(await failing()).toBeNull();
      expect(out.logs.join('\n')).not.toContain('secret-topic');
    } finally {
      await out.stop();
      r.close();
    }
  });

  it('count properly', () => {
    expect([alertText(1, 0), alertText(3, 0), alertText(3, 1), alertText(2, 2)]).toEqual([
      'One thing needs your attention. Open SOLVEN to see what.',
      '3 things need your attention. Open SOLVEN to see what.',
      '3 things need your attention, 1 of them urgently. Open SOLVEN to see what.',
      '2 things need your attention, urgently. Open SOLVEN to see what.',
    ]);
  });

  it('go only to a protected address', () => {
    const env = { SOLVEN_ENV: 'test', PUBLIC_ORIGIN: 'http://localhost:8400', DATABASE_URL: 'postgres://x', SOLVEN_KEYRING_FILE: '/k' };
    expect(loadConfig(env)).toMatchObject({ tracking: true, alertUrl: undefined });
    expect(loadConfig({ ...env, TRACKING: 'false', ALERT_URL: 'https://ntfy.example/topic' })).toMatchObject({ tracking: false, alertUrl: 'https://ntfy.example/topic' });
    for (const bad of ['http://ntfy.example/topic', 'nonsense', 'file:///etc/passwd']) expect(() => loadConfig({ ...env, ALERT_URL: bad })).toThrow(ConfigError);
  });
});
