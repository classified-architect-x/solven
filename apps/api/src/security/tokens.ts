import { createHash, randomBytes } from 'node:crypto';

/** 256 random bits, so a plain SHA-256 is enough to store it safely. */
export function newToken(): string {
  return randomBytes(32).toString('base64url');
}

export function hashToken(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 32 symbols, none easily confused

/** 80 random bits as four groups of four, e.g. K7QF-2MXB-9RTD-HW4P. */
export function newRecoveryCode(): string {
  const chars = [...randomBytes(16)].map((b) => ALPHABET[b & 31] as string);
  return [0, 4, 8, 12].map((i) => chars.slice(i, i + 4).join('')).join('-');
}

export function hashRecoveryCode(code: string): Buffer {
  return hashToken(code.toUpperCase().replace(/[^A-Z0-9]/g, ''));
}
