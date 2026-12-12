import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { totpCode } from '../src/auth/totp.js';
import { Client, PASSWORD, World } from './support/harness.js';

let w: World;
beforeAll(async () => {
  w = await World.start();
});
afterAll(() => w.stop());

const unpause = (userId: string) => w.admin.query('update users set locked_until = null, failed_attempts = 0 where id = $1', [userId]);

describe('accounts and sessions', () => {
  it('registers, signs in, and signs out for good', async () => {
    const p = await w.person('ada', { mfa: false });
    expect((await p.get('/v1/auth/me')).body).toMatchObject({ id: p.id, email: p.email, mfaEnabled: false, mfaPending: false });
    const stolen = p.cookie;
    expect((await p.post('/v1/auth/sign-out')).status).toBe(204);
    const replay = w.anonymous();
    replay.cookie = stolen;
    expect((await replay.get('/v1/auth/me')).code).toBe('UNAUTHENTICATED');
  });

  it('treats email case and spacing as the same account', async () => {
    const p = await w.person('case', { mfa: false });
    const again = await p.post('/v1/auth/register', { email: ` ${p.email.toUpperCase()} `, password: PASSWORD, displayName: 'x' });
    expect(again.code).toBe('EMAIL_IN_USE');
  });

  it('rejects weak passwords, and extra fields such as a role or status', async () => {
    const base = { email: 'weak@example.test', password: PASSWORD, displayName: 'x' };
    expect((await w.anonymous().post('/v1/auth/register', { ...base, password: 'password1234' })).code).toBe('WEAK_PASSWORD');
    expect((await w.anonymous().post('/v1/auth/register', { ...base, status: 'active', role: 'owner' })).code).toBe('VALIDATION_FAILED');
  });

  it('gives the same answer for an unknown email and a wrong password', async () => {
    const p = await w.person('same', { mfa: false });
    const wrong = await w.anonymous().post('/v1/auth/sign-in', { email: p.email, password: 'not the password' });
    const unknown = await w.anonymous().post('/v1/auth/sign-in', { email: 'nobody@example.test', password: 'not the password' });
    expect(wrong.status).toBe(401);
    expect({ ...unknown.body.error, requestId: '' }).toEqual({ ...wrong.body.error, requestId: '' });
  });

  it.each([undefined, 'x', 'A'.repeat(43), "' or 1=1 --"])('refuses the made-up session cookie %j', async (cookie) => {
    const c = w.anonymous();
    c.cookie = cookie;
    expect((await c.get('/v1/auth/me')).status).toBe(401);
  });

  it('stores only a hash of the session token', async () => {
    const p = await w.person('hash', { mfa: false });
    const { rows } = await w.admin.query('select * from sessions where user_id = $1', [p.id]);
    expect(JSON.stringify(rows)).not.toContain(p.cookie);
  });

  it('ends a session when idle, when expired, and when the account is disabled', async () => {
    for (const sql of [
      `update sessions set last_seen_at = now() - interval '31 minutes' where user_id = $1`,
      `update sessions set created_at = now() - interval '13 hours', expires_at = now() - interval '1 second' where user_id = $1`,
      `update users set status = 'disabled' where id = $1`,
    ]) {
      const p = await w.person('ends', { mfa: false });
      expect((await p.get('/v1/auth/me')).status).toBe(200);
      await w.admin.query(sql, [p.id]);
      expect((await p.get('/v1/auth/me')).status, sql).toBe(401);
    }
  });

  it('changing the password ends every other session and replaces this one', async () => {
    const p = await w.person('change', { mfa: false });
    const before = p.cookie;
    const other = w.anonymous();
    await other.post('/v1/auth/sign-in', { email: p.email, password: PASSWORD });
    expect((await p.post('/v1/auth/password', { currentPassword: 'wrong one', newPassword: 'another fine passphrase' })).code).toBe('INVALID_PASSWORD');
    expect((await p.post('/v1/auth/password', { currentPassword: PASSWORD, newPassword: 'another fine passphrase' })).status).toBe(204);
    expect(p.cookie).not.toBe(before);
    expect((await p.get('/v1/auth/me')).status).toBe(200);
    expect((await other.get('/v1/auth/me')).status).toBe(401);
    expect((await p.signIn()).status).toBe(401);
    expect((await p.signIn('another fine passphrase')).status).toBe(200);
  });

  it('lets people end their own sessions only', async () => {
    const [a, b] = [await w.person('mine', { mfa: false }), await w.person('theirs', { mfa: false })];
    const bSession = (await b.get('/v1/auth/sessions')).body.sessions[0].id;
    expect((await a.delete(`/v1/auth/sessions/${bSession}`)).status).toBe(404);
    expect((await b.get('/v1/auth/me')).status).toBe(200);
  });
});

describe('guessing is limited', () => {
  it('pauses the account after five failures, even for the right password', async () => {
    const p = await w.person('paused', { mfa: false });
    for (let i = 0; i < 5; i++) expect((await p.signIn('wrong wrong wrong')).status).toBe(401);
    expect((await p.signIn()).code).toBe('INVALID_CREDENTIALS');
    await unpause(p.id);
    expect((await p.signIn()).status).toBe(200);
    const { rows } = await w.admin.query(`select type from security_events where user_id = $1`, [p.id]);
    expect(rows.map((r) => r.type)).toContain('auth.account_paused');
  });

  it('cannot be beaten by guessing in parallel', async () => {
    const p = await w.person('parallel', { mfa: false });
    await Promise.all(Array.from({ length: 12 }, () => w.anonymous().post('/v1/auth/sign-in', { email: p.email, password: 'wrong wrong wrong' })));
    const { rows } = await w.admin.query('select failed_attempts, locked_until > now() as paused from users where id = $1', [p.id]);
    expect(rows[0]).toEqual({ failed_attempts: 5, paused: true });
  });

  it('signing in with the password does not reset guesses at the code', async () => {
    const p = await w.person('codes');
    let refused = 0;
    for (let round = 0; round < 4; round++) {
      const c = new Client(w.app);
      if ((await c.post('/v1/auth/sign-in', { email: p.email, password: PASSWORD })).status !== 200) {
        refused++;
        continue;
      }
      const res = await c.post('/v1/auth/mfa/verify', { code: '000000' });
      if (res.status === 429) refused++;
    }
    expect(refused).toBeGreaterThanOrEqual(2);
  });
});

describe('two-step verification', () => {
  it('blocks everything except finishing sign-in until the code is entered', async () => {
    const p = await w.person('pending');
    expect((await p.signIn()).body).toEqual({ mfaRequired: true });
    const halfway = p.cookie;
    expect((await p.get('/v1/organisations')).code).toBe('MFA_REQUIRED');
    expect((await p.post('/v1/auth/mfa/totp', { password: PASSWORD })).code).toBe('MFA_REQUIRED');
    await p.stepUp();
    expect((await p.get('/v1/organisations')).status).toBe(200);
    // The half-way session must not have become a full one.
    const old = w.anonymous();
    old.cookie = halfway;
    expect((await old.get('/v1/auth/me')).status).toBe(401);
  });

  it('accepts each code once', async () => {
    const p = await w.person('replay');
    const code = p.nextCode();
    await p.signIn();
    expect((await p.post('/v1/auth/mfa/verify', { code })).status).toBe(200);
    await p.signIn();
    expect((await p.post('/v1/auth/mfa/verify', { code })).code).toBe('INVALID_MFA_CODE');
  });

  it('accepts each recovery code once, and stores only hashes', async () => {
    const p = await w.person('recovery');
    const code = p.recoveryCodes[0] as string;
    const { rows } = await w.admin.query('select * from recovery_codes where user_id = $1', [p.id]);
    expect(rows).toHaveLength(10);
    expect(JSON.stringify(rows)).not.toContain(code);
    await p.signIn();
    expect((await p.post('/v1/auth/mfa/verify', { code })).body).toEqual({ recoveryCodeUsed: true });
    await p.signIn();
    expect((await p.post('/v1/auth/mfa/verify', { code })).code).toBe('INVALID_MFA_CODE');
  });

  it('two requests with the same code at once: only one succeeds', async () => {
    const p = await w.person('race');
    await p.signIn();
    const code = p.nextCode();
    const pending = p.cookie;
    const results = await Promise.all(
      [0, 1].map(() => {
        const c = w.anonymous();
        c.cookie = pending;
        return c.post('/v1/auth/mfa/verify', { code });
      }),
    );
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
  });

  it('keeps the shared secret encrypted in the database', async () => {
    const p = await w.person('secret');
    const { rows } = await w.admin.query('select secret_envelope from user_totp where user_id = $1', [p.id]);
    expect(rows[0].secret_envelope).toMatch(/^solven1\.A256GCM\.test-1\./);
    expect(rows[0].secret_envelope).not.toContain(p.secret);
  });

  it('cannot be replaced or turned off with the password alone', async () => {
    const p = await w.person('off');
    expect((await p.post('/v1/auth/mfa/totp', { password: PASSWORD })).code).toBe('MFA_ALREADY_ENABLED');
    w.advance(11 * 60);
    expect((await p.delete('/v1/auth/mfa/totp', { password: PASSWORD })).code).toBe('MFA_STEP_UP_REQUIRED');
    await p.stepUp();
    expect((await p.delete('/v1/auth/mfa/totp', { password: PASSWORD })).status).toBe(204);
  });

  it('rejects a code from someone else’s app', async () => {
    const [a, b] = [await w.person('own'), await w.person('other')];
    await a.signIn();
    expect((await a.post('/v1/auth/mfa/verify', { code: totpCode(b.secret, w.now()) })).code).toBe('INVALID_MFA_CODE');
  });
});
