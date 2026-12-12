import { getCurrency } from './currency.js';
import { CurrencyMismatchError, InvalidAmountError, PrecisionError } from './errors.js';
import { pow10 } from './rounding.js';

/**
 * An amount of a single currency in integer minor units.
 * Floating point is never used for authoritative amounts.
 */
export interface Money {
  readonly amount: bigint;
  readonly currency: string;
}

const DECIMAL_RE = /^(-)?(0|[1-9]\d*)(?:\.(\d+))?$/;
/** Guard against pathological inputs (DoS via huge bigints). 78 digits covers uint256. */
const MAX_INPUT_LENGTH = 80;

export function money(amount: bigint, currency: string): Money {
  getCurrency(currency); // validates
  return Object.freeze({ amount, currency });
}

/**
 * Parse a canonical decimal string ("1234.50") into minor units. Rejects
 * exponents, grouping separators, whitespace, leading '+', leading zeros and
 * any fractional precision the currency cannot represent. Never rounds.
 */
export function parseMoney(input: string, currency: string): Money {
  const c = getCurrency(currency);
  if (typeof input !== 'string' || input.length === 0 || input.length > MAX_INPUT_LENGTH) {
    throw new InvalidAmountError('expected a decimal string');
  }
  const m = DECIMAL_RE.exec(input);
  if (!m) throw new InvalidAmountError(JSON.stringify(input));
  const sign = m[1];
  const intPart = m[2] ?? '0';
  const frac = m[3] ?? '';
  if (frac.length > c.exponent) throw new PrecisionError(input, c.code, c.exponent);
  const minor = BigInt(intPart) * pow10(c.exponent) + BigInt(frac.padEnd(c.exponent, '0') || '0');
  return money(sign ? -minor : minor, c.code);
}

/** Parse a minor-unit integer string, e.g. from a NUMERIC(78,0) database column. */
export function parseMinorUnits(input: string | bigint, currency: string): Money {
  if (typeof input === 'bigint') return money(input, currency);
  if (!/^-?\d{1,78}$/.test(input)) throw new InvalidAmountError(JSON.stringify(input));
  return money(BigInt(input), currency);
}

export function formatMoney(m: Money): string {
  const { exponent } = getCurrency(m.currency);
  const neg = m.amount < 0n;
  const abs = neg ? -m.amount : m.amount;
  const digits = abs.toString().padStart(exponent + 1, '0');
  const int = exponent === 0 ? digits : digits.slice(0, -exponent);
  const frac = exponent === 0 ? '' : '.' + digits.slice(-exponent);
  return `${neg ? '-' : ''}${int}${frac}`;
}

export function assertSameCurrency(a: Money, b: Money): void {
  if (a.currency !== b.currency) throw new CurrencyMismatchError(a.currency, b.currency);
}

export function add(a: Money, b: Money): Money {
  assertSameCurrency(a, b);
  return money(a.amount + b.amount, a.currency);
}

export function subtract(a: Money, b: Money): Money {
  assertSameCurrency(a, b);
  return money(a.amount - b.amount, a.currency);
}

export function compare(a: Money, b: Money): -1 | 0 | 1 {
  assertSameCurrency(a, b);
  return a.amount < b.amount ? -1 : a.amount > b.amount ? 1 : 0;
}

export function isPositive(m: Money): boolean {
  return m.amount > 0n;
}

export function zero(currency: string): Money {
  return money(0n, currency);
}

/** JSON-safe representation: amounts are strings so no consumer can lose precision. */
export interface MoneyDTO {
  amount: string; // decimal major units, e.g. "12.30"
  minor: string; // integer minor units, e.g. "1230"
  currency: string;
}

export function toDTO(m: Money): MoneyDTO {
  return { amount: formatMoney(m), minor: m.amount.toString(), currency: m.currency };
}
