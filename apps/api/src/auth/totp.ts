import { Secret, TOTP } from 'otpauth';

const PERIOD = 30;

// SHA-1, 6 digits and 30 seconds are what authenticator apps support
// universally. HMAC-SHA-1 is not affected by SHA-1's collision weaknesses.
const make = (secret: string, label: string) => new TOTP({ issuer: 'SOLVEN', label, algorithm: 'SHA1', digits: 6, period: PERIOD, secret: Secret.fromBase32(secret) });

export function newTotpSecret(): string {
  return new Secret({ size: 20 }).base32;
}

export function totpUri(secret: string, email: string): string {
  return make(secret, email).toString();
}

/** The accepted time step, or null. Allows one step of clock drift either way. */
export function matchTotpStep(secret: string, code: string, now: Date): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const timestamp = now.getTime();
  const delta = make(secret, 'user').validate({ token: code, timestamp, window: 1 });
  return delta === null ? null : Math.floor(timestamp / 1000 / PERIOD) + delta;
}

export function totpCode(secret: string, now: Date): string {
  return make(secret, 'user').generate({ timestamp: now.getTime() });
}
