import { getCurrency } from './currency.js';
import { InvalidAmountError, StaleDataError, CurrencyMismatchError } from './errors.js';
import { money, type Money } from './money.js';
import { divRound, pow10, type RoundingMode } from './rounding.js';

/** Exact positive rational number parsed from a decimal string. */
export interface Rational {
  readonly num: bigint;
  readonly den: bigint;
}

const RATE_RE = /^(0|[1-9]\d*)(?:\.(\d{1,30}))?$/;

export function parseDecimalRational(input: string): Rational {
  if (input.length > 64) throw new InvalidAmountError('rate too long');
  const m = RATE_RE.exec(input);
  if (!m) throw new InvalidAmountError(`invalid rate ${JSON.stringify(input)}`);
  const frac = m[2] ?? '';
  const num = BigInt((m[1] ?? '0') + frac);
  const den = pow10(frac.length);
  if (num <= 0n) throw new InvalidAmountError('rate must be positive');
  return { num, den };
}

/**
 * A quoted exchange rate: 1 major unit of `base` = `rate` major units of
 * `quote`. Every rate carries provenance; there is no such thing as an
 * anonymous rate in SOLVEN.
 */
export interface ExchangeRate {
  readonly base: string;
  readonly quote: string;
  readonly rate: string; // decimal string, kept verbatim for audit
  readonly source: string;
  readonly observedAt: Date;
}

export function assertRateFresh(rate: ExchangeRate, now: Date, maxAgeMs: number): void {
  const age = now.getTime() - rate.observedAt.getTime();
  if (age < 0) throw new StaleDataError(`Rate ${rate.base}/${rate.quote} is timestamped in the future`);
  if (age > maxAgeMs) {
    throw new StaleDataError(
      `Rate ${rate.base}/${rate.quote} from ${rate.source} is ${Math.round(age / 1000)}s old (max ${Math.round(maxAgeMs / 1000)}s)`,
    );
  }
}

/**
 * Convert using exact rational arithmetic and a single explicit rounding step:
 *   quoteMinor = baseMinor * num * 10^eq / (den * 10^eb)
 */
export function convert(
  amount: Money,
  rate: ExchangeRate,
  mode: RoundingMode,
  freshness: { now: Date; maxAgeMs: number },
): Money {
  if (amount.currency !== rate.base) throw new CurrencyMismatchError(amount.currency, rate.base);
  assertRateFresh(rate, freshness.now, freshness.maxAgeMs);
  const eb = getCurrency(rate.base).exponent;
  const eq = getCurrency(rate.quote).exponent;
  const r = parseDecimalRational(rate.rate);
  const numerator = amount.amount * r.num * pow10(eq);
  const denominator = r.den * pow10(eb);
  return money(divRound(numerator, denominator, mode), rate.quote);
}
