import { randomBytes } from 'node:crypto';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { matchTotpStep, newTotpSecret, totpCode } from '../src/auth/totp.js';
import { ConfigError, loadConfig } from '../src/config.js';
import { DecryptionError, envelopeKeyId, Keyring, loadKeyring, open, rewrap, seal } from '../src/security/envelope.js';
import { hashPassword, passwordProblem, verifyPassword } from '../src/security/passwords.js';
import { hashRecoveryCode, newRecoveryCode } from '../src/security/tokens.js';

const k1 = randomBytes(32);
const k2 = randomBytes(32);
const ring = new Keyring('k1', new Map([['k1', k1]]));

describe('envelope encryption', () => {
  it('round-trips, and never produces the same ciphertext twice', () => {
    const a = seal(ring, 'made-up välue, not a secret', 'ctx');
    expect(open(ring, a, 'ctx')).toBe('made-up välue, not a secret');
    expect(a).not.toContain('secret');
    expect(seal(ring, 'made-up välue, not a secret', 'ctx')).not.toBe(a);
  });

  it('refuses a ciphertext moved to another context', () => {
    expect(() => open(ring, seal(ring, 'x', 'credential/org-a/1'), 'credential/org-b/1')).toThrow(DecryptionError);
  });

  it('refuses any altered byte', () => {
    const envelope = seal(ring, 'value', 'ctx');
    const parts = envelope.split('.');
    for (const i of [3, 4]) {
      const bytes = Buffer.from(parts[i] as string, 'base64url');
      for (let at = 0; at < bytes.length; at++) {
        const changed = Buffer.from(bytes);
        changed[at] = (changed[at] as number) ^ 1;
        const forged = parts.map((p, n) => (n === i ? changed.toString('base64url') : p)).join('.');
        expect(() => open(ring, forged, 'ctx')).toThrow(DecryptionError);
      }
    }
  });

  it.each(['', 'nonsense', 'solven1.A256GCM.k1', 'solven2.A256GCM.k1.AA.AA', 'solven1.NONE.k1.AA.AA', 'solven1.A256GCM.k1.AA.AA'])('refuses malformed envelope %j', (bad) => {
    expect(() => open(ring, bad, 'ctx')).toThrow(DecryptionError);
  });

  it('re-wraps to a new key, after which the old key is not needed', () => {
    const before = seal(ring, 'value', 'ctx');
    const after = rewrap(
      new Keyring(
        'k2',
        new Map([
          ['k1', k1],
          ['k2', k2],
        ]),
      ),
      before,
      'ctx',
    );
    expect(envelopeKeyId(after)).toBe('k2');
    expect(open(new Keyring('k2', new Map([['k2', k2]])), after, 'ctx')).toBe('value');
    expect(() => open(new Keyring('k2', new Map([['k2', k2]])), before, 'ctx')).toThrow(DecryptionError);
  });

  it('does not reveal keys when serialised', () => {
    expect(JSON.stringify({ ring })).toBe('{"ring":"[keyring]"}');
  });
});

describe('keyring file', () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'solven-keyring-'));
  });
  afterAll(() => rm(dir, { recursive: true }));
  const file = async (content: string, mode = 0o600) => {
    const path = join(dir, randomBytes(4).toString('hex'));
    await writeFile(path, content);
    await chmod(path, mode);
    return path;
  };

  it('loads a valid file', async () => {
    expect((await loadKeyring(await file(JSON.stringify({ active: 'a', keys: { a: k1.toString('base64') } })))).activeKeyId).toBe('a');
  });
  it('refuses a file other users can read', async () => {
    await expect(loadKeyring(await file(JSON.stringify({ active: 'a', keys: { a: k1.toString('base64') } }), 0o644))).rejects.toThrow(/chmod 600/);
  });
  it('never quotes key material in errors', async () => {
    const error = await loadKeyring(await file(`{"active":"a","keys":{"a":"${k1.toString('base64')}"`)).catch((e: Error) => e);
    expect(String(error)).not.toContain(k1.toString('base64').slice(0, 10));
  });
  it('refuses short keys', async () => {
    await expect(loadKeyring(await file(JSON.stringify({ active: 'a', keys: { a: randomBytes(16).toString('base64') } })))).rejects.toThrow(/32 bytes/);
  });
});

describe('passwords', () => {
  it('verifies the right password only', async () => {
    const hash = await hashPassword('a long enough passphrase');
    expect(hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect((await verifyPassword('a long enough passphrase', hash)).valid).toBe(true);
    expect((await verifyPassword('a long enough passphrasE', hash)).valid).toBe(false);
  });
  it('agrees with an independent Argon2id implementation', async () => {
    // Produced by argon2-cffi 25.1.0 (Python), not by this code.
    const known = '$argon2id$v=19$m=19456,t=2,p=1$Zml4ZWQtc2FsdC0xNmJ5dA$ZWuu8LCAfOXt346CKC7ibUfEaO1+qekkLU+88o4KSOs';
    expect((await verifyPassword('known answer passphrase', known)).valid).toBe(true);
    expect((await verifyPassword('known answer passphrasf', known)).valid).toBe(false);
  });
  it('refuses hashes with absurd cost settings', async () => {
    const hash = (await hashPassword('a long enough passphrase')).replace('m=19456', 'm=9999999');
    await expect(verifyPassword('x', hash)).rejects.toThrow(/out of range/);
  });
  it.each([
    ['short', 'a@b.c'],
    ['password123456', 'a@b.c'],
    ['aaaaaaaaaaaaaaa', 'a@b.c'],
    ['marigold-2026!', 'marigold@b.c'],
    [`${'x'.repeat(129)}abcde`, 'a@b.c'],
  ])('rejects %j', (pw, email) => {
    expect(passwordProblem(pw, email)).toBeTypeOf('string');
  });
  it('accepts a passphrase', () => expect(passwordProblem('correct horse battery staple', 'a@b.c')).toBeUndefined());
});

describe('one-time codes', () => {
  it('accepts one step of drift and nothing more', () => {
    const secret = newTotpSecret();
    const now = new Date('2026-01-01T00:00:15Z');
    const at = (s: number) => matchTotpStep(secret, totpCode(secret, now), new Date(now.getTime() + s * 1000));
    const step = Math.floor(now.getTime() / 30_000);
    expect([at(0), at(30), at(-30)]).toEqual([step, step, step]);
    expect([at(60), at(-60)]).toEqual([null, null]);
  });
  it('reads recovery codes however they are typed', () => {
    const code = newRecoveryCode();
    expect(code).toMatch(/^([A-HJ-NP-Z2-9]{4}-){3}[A-HJ-NP-Z2-9]{4}$/);
    expect(hashRecoveryCode(code.toLowerCase().replaceAll('-', ' '))).toEqual(hashRecoveryCode(code));
  });
});

describe('configuration', () => {
  const good = { SOLVEN_ENV: 'production', PUBLIC_ORIGIN: 'https://solven.example', DATABASE_URL: 'postgres://u:hunter2@h/db', SOLVEN_KEYRING_FILE: '/k' };
  it('closes registration and secures cookies by default', () => {
    expect(loadConfig(good)).toMatchObject({ allowRegistration: false, secureCookies: true, trustProxy: false, host: '127.0.0.1' });
  });
  it('refuses plain http in production', () => expect(() => loadConfig({ ...good, PUBLIC_ORIGIN: 'http://solven.example' })).toThrow(ConfigError));
  it('refuses an origin with a path', () => expect(() => loadConfig({ ...good, PUBLIC_ORIGIN: 'https://solven.example/app' })).toThrow(/origin only/));
  it('names the bad variable without its value', () => {
    expect(() => loadConfig({ ...good, DATABASE_URL: 'mysql://u:hunter2@h/db' })).toThrow(expect.objectContaining({ message: expect.not.stringContaining('hunter2') }));
    expect(() => loadConfig({ ...good, DATABASE_URL: 'mysql://u:hunter2@h/db' })).toThrow(/DATABASE_URL/);
  });
});
