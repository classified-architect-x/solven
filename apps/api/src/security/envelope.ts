import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { z } from 'zod';

/**
 * Envelope encryption for secrets stored in the database.
 *
 * Each secret is encrypted with its own random data key, and the data key is
 * encrypted ("wrapped") with a keyring key that lives outside the database.
 * Changing keyring keys therefore only means re-wrapping data keys.
 *
 * Every envelope names its format version, algorithm suite and key, so a new
 * suite can be added to SUITES and old envelopes migrated gradually. The
 * caller's context string is authenticated too: a ciphertext copied onto a
 * different record or organisation will not decrypt.
 */
interface Suite {
  readonly keyBytes: number;
  encrypt(key: Buffer, plaintext: Buffer, aad: string): Buffer;
  decrypt(key: Buffer, sealed: Buffer, aad: string): Buffer;
}

const NONCE_BYTES = 12;
const TAG_BYTES = 16;

const A256GCM: Suite = {
  keyBytes: 32,
  encrypt(key, plaintext, aad) {
    const nonce = randomBytes(NONCE_BYTES);
    const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES });
    cipher.setAAD(Buffer.from(aad, 'utf8'));
    return Buffer.concat([nonce, cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  },
  decrypt(key, sealed, aad) {
    if (sealed.length < NONCE_BYTES + TAG_BYTES) throw new DecryptionError();
    const decipher = createDecipheriv('aes-256-gcm', key, sealed.subarray(0, NONCE_BYTES), { authTagLength: TAG_BYTES });
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(sealed.subarray(sealed.length - TAG_BYTES));
    return Buffer.concat([decipher.update(sealed.subarray(NONCE_BYTES, sealed.length - TAG_BYTES)), decipher.final()]);
  },
};

const SUITES: ReadonlyMap<string, Suite> = new Map([['A256GCM', A256GCM]]);
const ACTIVE_SUITE = 'A256GCM';
const KEY_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;

/** Deliberately carries no detail: callers must not leak why decryption failed. */
export class DecryptionError extends Error {
  override readonly name = 'DecryptionError';
  constructor() {
    super('The stored secret could not be decrypted.');
  }
}

export class Keyring {
  readonly activeKeyId: string;
  readonly #keys: ReadonlyMap<string, Buffer>;

  constructor(activeKeyId: string, keys: ReadonlyMap<string, Buffer>) {
    for (const [id, key] of keys) {
      if (!KEY_ID.test(id)) throw new Error('Keyring key ids must use lower-case letters, digits and hyphens.');
      if (key.length !== 32) throw new Error(`Keyring key ${id} must be exactly 32 bytes.`);
    }
    if (!keys.has(activeKeyId)) throw new Error('The active keyring key does not exist.');
    this.activeKeyId = activeKeyId;
    this.#keys = keys;
  }

  key(id: string): Buffer {
    const key = this.#keys.get(id);
    if (!key) throw new DecryptionError();
    return key;
  }

  /** Keep key material out of logs and error reports. */
  toJSON(): string {
    return '[keyring]';
  }
}

const KeyringFile = z.strictObject({
  active: z.string(),
  keys: z.record(z.string(), z.base64()),
});

export async function loadKeyring(file: string): Promise<Keyring> {
  if (process.platform !== 'win32') {
    const { mode } = await stat(file);
    if ((mode & 0o077) !== 0) throw new Error('The keyring file must be readable only by its owner (chmod 600).');
  }
  let parsed: z.infer<typeof KeyringFile>;
  try {
    parsed = KeyringFile.parse(JSON.parse(await readFile(file, 'utf8')));
  } catch {
    // The original error could quote key material, so it is not passed on.
    throw new Error('The keyring file is not valid. Expected {"active": "<id>", "keys": {"<id>": "<base64, 32 bytes>"}}.');
  }
  return new Keyring(parsed.active, new Map(Object.entries(parsed.keys).map(([id, k]) => [id, Buffer.from(k, 'base64')])));
}

interface Parts {
  readonly suiteId: string;
  readonly suite: Suite;
  readonly keyId: string;
  readonly wrapped: Buffer;
  readonly data: Buffer;
}

const wrapContext = (suiteId: string, keyId: string, context: string) => `solven/1/wrap/${suiteId}/${keyId}/${context}`;
const dataContext = (suiteId: string, context: string) => `solven/1/data/${suiteId}/${context}`;
const encode = (suiteId: string, keyId: string, wrapped: Buffer, data: Buffer) => ['solven1', suiteId, keyId, wrapped.toString('base64url'), data.toString('base64url')].join('.');

function parse(envelope: string): Parts {
  const [version, suiteId, keyId, wrapped, data, ...rest] = envelope.split('.');
  const suite = suiteId === undefined ? undefined : SUITES.get(suiteId);
  if (version !== 'solven1' || !suiteId || !suite || !keyId || !wrapped || !data || rest.length > 0) throw new DecryptionError();
  return { suiteId, suite, keyId, wrapped: Buffer.from(wrapped, 'base64url'), data: Buffer.from(data, 'base64url') };
}

function unwrap(keyring: Keyring, p: Parts, context: string): Buffer {
  return p.suite.decrypt(keyring.key(p.keyId), p.wrapped, wrapContext(p.suiteId, p.keyId, context));
}

export function seal(keyring: Keyring, plaintext: string, context: string): string {
  const suite = SUITES.get(ACTIVE_SUITE) as Suite;
  const dataKey = randomBytes(suite.keyBytes);
  try {
    const keyId = keyring.activeKeyId;
    const wrapped = suite.encrypt(keyring.key(keyId), dataKey, wrapContext(ACTIVE_SUITE, keyId, context));
    const data = suite.encrypt(dataKey, Buffer.from(plaintext, 'utf8'), dataContext(ACTIVE_SUITE, context));
    return encode(ACTIVE_SUITE, keyId, wrapped, data);
  } finally {
    dataKey.fill(0);
  }
}

export function open(keyring: Keyring, envelope: string, context: string): string {
  const p = parse(envelope);
  let dataKey: Buffer | undefined;
  try {
    dataKey = unwrap(keyring, p, context);
    return p.suite.decrypt(dataKey, p.data, dataContext(p.suiteId, context)).toString('utf8');
  } catch {
    throw new DecryptionError();
  } finally {
    dataKey?.fill(0);
  }
}

/** Move an envelope to the active keyring key without decrypting the secret itself. */
export function rewrap(keyring: Keyring, envelope: string, context: string): string {
  const p = parse(envelope);
  if (p.keyId === keyring.activeKeyId) return envelope;
  let dataKey: Buffer | undefined;
  try {
    dataKey = unwrap(keyring, p, context);
    const wrapped = p.suite.encrypt(keyring.key(keyring.activeKeyId), dataKey, wrapContext(p.suiteId, keyring.activeKeyId, context));
    return encode(p.suiteId, keyring.activeKeyId, wrapped, p.data);
  } catch {
    throw new DecryptionError();
  } finally {
    dataKey?.fill(0);
  }
}

export function envelopeKeyId(envelope: string): string {
  return parse(envelope).keyId;
}

/** What each envelope is bound to. Changing these strings orphans stored secrets. */
export const secretContext = {
  totp: (userId: string) => `totp/${userId}`,
  credential: (orgId: string, credentialId: string) => `credential/${orgId}/${credentialId}`,
  beneficiary: (orgId: string, beneficiaryId: string) => `beneficiary/${orgId}/${beneficiaryId}`,
  bitcoinWallet: (orgId: string, walletId: string) => `bitcoin-wallet/${orgId}/${walletId}`,
  statementAccount: (orgId: string, accountId: string) => `statement-account/${orgId}/${accountId}`,
} as const;
