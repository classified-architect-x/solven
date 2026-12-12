import { connect, createServer, type Server, type Socket } from 'node:net';
import Fastify from 'fastify';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { requireDeclaredAccess } from '../src/http/app.js';
import { loadMigrations, migrate } from '../src/migrate.js';
import { PASSWORD, World } from './support/harness.js';

let w: World;
beforeAll(async () => {
  w = await World.start();
});
afterAll(() => w.stop());

const nowhere = '00000000-0000-4000-8000-000000000000';

describe('HTTP defences', () => {
  const credentials = { email: 'a@example.test', password: PASSWORD };

  it.each<[string, Record<string, string>]>([
    ['no CSRF header', { 'x-solven-csrf': '' }],
    ['another origin', { origin: 'https://evil.example' }],
    ['a cross-site browser request', { 'sec-fetch-site': 'cross-site' }],
    ['a sibling subdomain', { 'sec-fetch-site': 'same-site' }],
  ])('refuses a change with %s', async (_name, headers) => {
    expect((await w.anonymous().send('POST', '/v1/auth/sign-in', credentials, headers)).code).toBe('CSRF_CHECK_FAILED');
  });

  it('never allows another site to read responses', async () => {
    const res = await w.anonymous().send('GET', '/health/live', undefined, { origin: 'https://evil.example' });
    expect(Object.keys(res.headers).filter((h) => h.startsWith('access-control'))).toEqual([]);
  });

  it('sends protective headers on every kind of answer', async () => {
    const c = w.anonymous();
    for (const res of [await c.get('/health/live'), await c.get('/v1/auth/me'), await c.get('/nowhere')]) {
      expect(res.headers).toMatchObject({ 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer', 'cache-control': 'no-store' });
      expect(res.headers['content-security-policy']).toContain("default-src 'none'");
      expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    }
  });

  it('sets a strict cookie, hardened further over https', async () => {
    const p = await w.person('cookie', { mfa: false });
    const raw = String((await p.signIn()).headers['set-cookie']);
    expect(raw).toMatch(/HttpOnly/);
    expect(raw).toMatch(/SameSite=Strict/);
    const origin = 'https://solven.example';
    const secure = await World.start({ config: { secureCookies: true, publicOrigin: origin } });
    const res = await secure.anonymous().send('POST', '/v1/auth/sign-in', { email: p.email, password: PASSWORD }, { origin });
    await secure.stop();
    const hardened = String(res.headers['set-cookie']);
    expect(hardened).toMatch(/^__Host-solven_session=/);
    for (const attribute of ['Path=/;', 'Secure', 'HttpOnly', 'SameSite=Strict']) expect(hardened).toContain(attribute);
    expect(hardened).not.toContain('Domain');
    expect(res.headers['strict-transport-security']).toContain('max-age=31536000');
  });

  it('rejects oversized, malformed and non-JSON bodies', async () => {
    expect((await w.anonymous().post('/v1/auth/sign-in', { email: 'a@b.cd', password: 'x'.repeat(70_000) })).code).toBe('BODY_TOO_LARGE');
    const raw = async (payload: string, type: string) => {
      const res = await w.app.inject({ method: 'POST', url: '/v1/auth/sign-in', headers: { 'x-solven-csrf': '1', 'content-type': type }, payload });
      return res.json().error.code;
    };
    expect(await raw('{"email":', 'application/json')).toBe('BAD_REQUEST');
    expect(await raw('email=a', 'application/x-www-form-urlencoded')).toBe('UNSUPPORTED_MEDIA_TYPE');
    expect(await raw('{"__proto__":{"admin":true},"email":"a@b.cd","password":"x"}', 'application/json')).toBe('BAD_REQUEST');
  });

  it('names the wrong field but never repeats what was sent', async () => {
    const res = await w.anonymous().post('/v1/auth/sign-in', { email: 'not-an-email-VALUE', password: '' });
    expect(res.body.error.fields.map((f: { path: string }) => f.path).sort()).toEqual(['email', 'password']);
    expect(JSON.stringify(res.body)).not.toContain('VALUE');
  });

  it('limits sign-in requests from one address', async () => {
    const limited = await World.start({ rateLimits: { general: 1000, signIn: 3, outside: 1000 } });
    const codes = [];
    for (let i = 0; i < 5; i++) codes.push((await limited.anonymous().post('/v1/auth/sign-in', credentials)).code);
    await limited.stop();
    expect(codes).toEqual(['INVALID_CREDENTIALS', 'INVALID_CREDENTIALS', 'INVALID_CREDENTIALS', 'RATE_LIMITED', 'RATE_LIMITED']);
  });

  it('believes a forwarded address only when told to trust the proxy', async () => {
    const addressSeen = async (world: World) => {
      const p = await world.person('proxy', { mfa: false });
      await p.send('POST', '/v1/auth/sign-in', { email: p.email, password: PASSWORD }, { 'x-forwarded-for': '203.0.113.9' });
      const { sessions } = (await p.get('/v1/auth/sessions')).body as { sessions: { ip: string; current: boolean }[] };
      return sessions.find((s) => s.current)?.ip;
    };
    const trusting = await World.start({ config: { trustProxy: true } });
    const seen = [await addressSeen(w), await addressSeen(trusting)];
    await trusting.stop();
    expect(seen).toEqual(['127.0.0.1', '203.0.113.9']);
  });

  it('closes registration when configured to', async () => {
    const closed = await World.start({ config: { allowRegistration: false } });
    const res = await closed.anonymous().post('/v1/auth/register', { email: 'n@example.test', password: PASSWORD, displayName: 'n' });
    await closed.stop();
    expect(res.code).toBe('REGISTRATION_CLOSED');
  });

  it('only the expected routes answer without a session', async () => {
    const { paths } = (await w.anonymous().get('/openapi.json')).body as { paths: Record<string, Record<string, unknown>> };
    const open: string[] = [];
    for (const [path, methods] of Object.entries(paths)) {
      for (const method of Object.keys(methods)) {
        const res = await w.anonymous().send(method.toUpperCase() as 'GET', path.replaceAll(/\{\w+\}/g, nowhere));
        if (res.code !== 'UNAUTHENTICATED') open.push(`${method} ${path}`);
      }
    }
    expect(open.sort()).toEqual(['get /health/live', 'get /health/ready', 'post /v1/auth/register', 'post /v1/auth/sign-in']);
  });

  it('a route that does not declare who may call it cannot be added', () => {
    const app = Fastify();
    requireDeclaredAccess(app as never);
    expect(() => app.get('/declared', { config: { access: 'public' } }, async () => 'ok')).not.toThrow();
    expect(() => app.get('/forgotten', async () => 'ok')).toThrow(/does not declare its access/);
  });
});

/** A TCP relay in front of PostgreSQL that a test can cut and restore. */
class Relay {
  port = 0;
  readonly #target: URL;
  readonly #sockets = new Set<Socket>();
  #server: Server | undefined;

  constructor(target: URL) {
    this.#target = target;
  }

  async up(): Promise<void> {
    const server = createServer((inbound) => {
      const outbound = connect(Number(this.#target.port), this.#target.hostname);
      const closeBoth = () => {
        inbound.destroy();
        outbound.destroy();
      };
      for (const s of [inbound, outbound]) {
        this.#sockets.add(s);
        s.on('error', closeBoth).on('close', closeBoth);
      }
      inbound.pipe(outbound).pipe(inbound);
    });
    await new Promise<void>((done) => server.listen(this.port, '127.0.0.1', done));
    this.port = (server.address() as { port: number }).port;
    this.#server = server;
  }

  async down(): Promise<void> {
    const closed = new Promise((done) => this.#server?.close(done));
    for (const s of this.#sockets) s.destroy();
    this.#sockets.clear();
    await closed;
  }
}

describe('when the database goes away', () => {
  it('says so, confirms nothing, stays alive, and recovers without a restart', async () => {
    const url = new URL(inject('appUrl'));
    const relay = new Relay(new URL(url.href));
    await relay.up();
    url.port = String(relay.port);
    const world = await World.start({ databaseUrl: url.href });
    const p = await world.person('outage', { mfa: false });
    expect((await p.get('/health/ready')).body).toEqual({ status: 'ready', database: 'ok', tracking: 'off' });

    await relay.down();
    expect((await p.get('/health/live')).status).toBe(200);
    expect((await p.get('/health/ready')).body).toEqual({ status: 'not_ready', database: 'unavailable' });
    for (const res of [await p.get('/v1/auth/me'), await p.post('/v1/organisations', { name: 'During outage' })]) {
      expect([res.status, res.code]).toEqual([503, 'SERVICE_UNAVAILABLE']);
      expect(JSON.stringify(res.body)).not.toMatch(/ECONN|127\.0\.0\.1|postgres/i);
    }

    await relay.up();
    expect((await p.get('/v1/auth/me')).status).toBe(200);
    expect((await p.get('/v1/organisations')).body.organisations).toEqual([]);
    await world.stop();
    await relay.down();
  });
});

describe('when the database is too busy', () => {
  it('says the change was not done, and it really was not', async () => {
    const owner = await w.person('busy');
    const org = await w.organisation(owner);
    const url = `/v1/organisations/${org}`;
    const freeze = () => owner.post(`${url}/freezes`, { scope: 'organisation', reason: 'while busy' });
    // Hold the lock that every audit record of this organisation needs.
    await w.admin.query('begin');
    await w.admin.query(`select pg_advisory_xact_lock(hashtextextended('audit-chain:' || $1, 0))`, [org]);
    const during = await freeze();
    await w.admin.query('rollback');
    expect([during.status, during.code]).toEqual([503, 'SERVICE_BUSY']);
    expect((await owner.get(`${url}/controls`)).body.freezes).toEqual([]);
    expect((await freeze()).status).toBe(201);
  });
});

describe('migrations', () => {
  it('are safe to run again', async () => {
    expect(await migrate(inject('ownerUrl'))).toBe(0);
  });

  it('refuse to run if an applied migration was edited afterwards', async () => {
    const { rows } = await w.admin.query('select checksum from schema_migrations where version = 1');
    await w.admin.query(`update schema_migrations set checksum = 'different' where version = 1`);
    try {
      await expect(migrate(inject('ownerUrl'))).rejects.toThrow(/changed after it was applied/);
    } finally {
      await w.admin.query('update schema_migrations set checksum = $1 where version = 1', [rows[0].checksum]);
    }
  });

  it('three runs at once on an empty database apply each migration once', async () => {
    const name = `solven_test_migrate_${Date.now()}`;
    const url = new URL(inject('ownerUrl'));
    url.pathname = `/${name}`;
    await w.admin.query(`create database ${name} owner solven_owner`);
    try {
      const counts = await Promise.all([1, 2, 3].map(() => migrate(url.href)));
      expect(counts.sort()).toEqual([0, 0, (await loadMigrations()).length]);
    } finally {
      await w.admin.query(`drop database ${name} with (force)`);
    }
  });
});
