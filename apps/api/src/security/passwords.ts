import { argon2, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Argon2id through Node's own OpenSSL binding. Parameters follow the OWASP
 * password storage guidance (19 MiB, 2 passes, 1 lane) and are stored with each
 * hash, so they can be raised later and old hashes upgraded at next sign-in.
 */
const CURRENT = { memory: 19_456, passes: 2, parallelism: 1 } as const;
const SALT_BYTES = 16;
const HASH_BYTES = 32;
/** Upper bounds when reading a stored hash, so a corrupt row cannot exhaust memory. */
const MAX = { memory: 262_144, passes: 10, parallelism: 4 } as const;

interface Params {
  readonly memory: number;
  readonly passes: number;
  readonly parallelism: number;
}

const PHC = /^\$argon2id\$v=19\$m=(\d{1,7}),t=(\d{1,2}),p=(\d)\$([A-Za-z0-9+/]{22,86})\$([A-Za-z0-9+/]{43})$/;

function derive(password: string, salt: Buffer, p: Params): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    argon2(
      'argon2id',
      { message: Buffer.from(password.normalize('NFKC'), 'utf8'), nonce: salt, parallelism: p.parallelism, tagLength: HASH_BYTES, memory: p.memory, passes: p.passes },
      (err, key) => (err ? reject(err) : resolve(Buffer.from(key))),
    );
  });
}

const b64 = (b: Buffer) => b.toString('base64').replaceAll('=', '');

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const hash = await derive(password, salt, CURRENT);
  return `$argon2id$v=19$m=${CURRENT.memory},t=${CURRENT.passes},p=${CURRENT.parallelism}$${b64(salt)}$${b64(hash)}`;
}

export async function verifyPassword(password: string, stored: string): Promise<{ valid: boolean; needsRehash: boolean }> {
  const m = PHC.exec(stored);
  if (!m) throw new Error('Stored password hash has an unknown format.');
  const p = { memory: Number(m[1]), passes: Number(m[2]), parallelism: Number(m[3]) };
  if (p.memory > MAX.memory || p.passes > MAX.passes || p.parallelism > MAX.parallelism) throw new Error('Stored password hash parameters are out of range.');
  const actual = await derive(password, Buffer.from(m[4] as string, 'base64'), p);
  const valid = timingSafeEqual(actual, Buffer.from(m[5] as string, 'base64'));
  const needsRehash = p.memory < CURRENT.memory || p.passes < CURRENT.passes;
  return { valid, needsRehash };
}

export const PASSWORD_MIN = 12;
export const PASSWORD_MAX = 128;

/** A short list of patterns seen constantly in breaches; not a full breach check. */
const COMMON = ['password', 'passw0rd', 'qwerty', 'letmein', 'welcome', 'iloveyou', 'administrator', 'changeme', '123456', 'abcdef', 'solven'];

/** Returns a plain-language problem, or undefined when the password is acceptable. */
export function passwordProblem(password: string, email: string): string | undefined {
  const length = [...password].length;
  if (length < PASSWORD_MIN) return `Use at least ${PASSWORD_MIN} characters.`;
  if (length > PASSWORD_MAX) return `Use at most ${PASSWORD_MAX} characters.`;
  const lower = password.toLowerCase();
  if (new Set(lower).size < 5) return 'Use more varied characters.';
  // Compare what is left after removing the predictable part.
  const localPart = email.split('@')[0] ?? '';
  for (const word of [...COMMON, ...(localPart.length >= 4 ? [localPart] : [])]) {
    if (lower.includes(word) && lower.replaceAll(word, '').replace(/[\d\W_]/g, '').length < 6) return 'This password is too easy to guess.';
  }
  return undefined;
}
