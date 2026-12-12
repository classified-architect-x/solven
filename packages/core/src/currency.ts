import { UnknownCurrencyError } from './errors.js';

/** `test` units have no value and can never be exchanged for, or mixed with, real ones. */
export type CurrencyKind = 'fiat' | 'crypto' | 'test';

export interface Currency {
  /** ISO 4217 alpha code for fiat; conventional ticker for native crypto units. */
  readonly code: string;
  /** Number of minor-unit digits. Amounts are stored as integers of minor units. */
  readonly exponent: number;
  readonly kind: CurrencyKind;
  readonly name: string;
}

/**
 * Deliberately small, verified registry. Exponents for fiat follow ISO 4217
 * minor units. BTC uses satoshis (1e-8). Tokens (stablecoins etc.) are NOT
 * listed here: their decimals are defined per chain and per token contract and
 * must come from a chain adapter that has verified the token metadata.
 */
const REGISTRY: ReadonlyMap<string, Currency> = new Map(
  (
    [
      ['USD', 2, 'fiat', 'US Dollar'],
      ['EUR', 2, 'fiat', 'Euro'],
      ['GBP', 2, 'fiat', 'Pound Sterling'],
      ['ZAR', 2, 'fiat', 'South African Rand'],
      ['CHF', 2, 'fiat', 'Swiss Franc'],
      ['CAD', 2, 'fiat', 'Canadian Dollar'],
      ['AUD', 2, 'fiat', 'Australian Dollar'],
      ['CNY', 2, 'fiat', 'Yuan Renminbi'],
      ['INR', 2, 'fiat', 'Indian Rupee'],
      ['NGN', 2, 'fiat', 'Naira'],
      ['KES', 2, 'fiat', 'Kenyan Shilling'],
      ['JPY', 0, 'fiat', 'Yen'],
      ['KRW', 0, 'fiat', 'Won'],
      ['KWD', 3, 'fiat', 'Kuwaiti Dinar'],
      ['BHD', 3, 'fiat', 'Bahraini Dinar'],
      ['BTC', 8, 'crypto', 'Bitcoin'],
      ['TBTC', 8, 'test', 'Bitcoin test coins (no value)'],
    ] as const
  ).map(([code, exponent, kind, name]) => [code, { code, exponent, kind, name }]),
);

export function getCurrency(code: string): Currency {
  const c = REGISTRY.get(code);
  if (!c) throw new UnknownCurrencyError(code);
  return c;
}

export function isSupportedCurrency(code: string): boolean {
  return REGISTRY.has(code);
}

export function listCurrencies(): Currency[] {
  return [...REGISTRY.values()];
}
