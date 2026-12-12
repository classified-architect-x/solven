import { describe, expect, it } from 'vitest';
import {
  add,
  allocate,
  calculateBasisPointFee,
  compare,
  convert,
  divRound,
  formatMoney,
  getCurrency,
  money,
  parseDecimalRational,
  parseMinorUnits,
  parseMoney,
  type RoundingMode,
  subtract,
} from '../src/index.js';

// Small deterministic PRNG so randomized tests are reproducible.
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}
const randBig = (r: () => number, max: number) => BigInt(Math.floor(r() * max)) * (r() < 0.5 ? -1n : 1n);

describe('currency registry', () => {
  it('uses ISO 4217 minor units', () => {
    expect(getCurrency('USD').exponent).toBe(2);
    expect(getCurrency('JPY').exponent).toBe(0);
    expect(getCurrency('BHD').exponent).toBe(3);
    expect(getCurrency('BTC').exponent).toBe(8);
  });
  it('rejects unknown currencies', () => {
    expect(() => getCurrency('XYZ')).toThrow(/Unknown/);
    expect(() => parseMoney('1', 'usd')).toThrow(/Unknown/);
  });
});

describe('parseMoney / formatMoney', () => {
  it('parses exact decimals into minor units', () => {
    expect(parseMoney('12.34', 'USD').amount).toBe(1234n);
    expect(parseMoney('12.3', 'USD').amount).toBe(1230n);
    expect(parseMoney('12', 'USD').amount).toBe(1200n);
    expect(parseMoney('0.00000001', 'BTC').amount).toBe(1n);
    expect(parseMoney('-0.5', 'USD').amount).toBe(-50n);
    expect(parseMoney('100', 'JPY').amount).toBe(100n);
    expect(parseMoney('1.234', 'KWD').amount).toBe(1234n);
  });
  it('never rounds: excess precision is an error', () => {
    expect(() => parseMoney('0.001', 'USD')).toThrow(/fractional digits/);
    expect(() => parseMoney('1.5', 'JPY')).toThrow(/fractional digits/);
    expect(() => parseMoney('0.000000001', 'BTC')).toThrow(/fractional digits/);
  });
  it('rejects non-canonical and hostile inputs', () => {
    for (const bad of ['', ' 1', '1 ', '+1', '1e3', '1,000', '01', '.5', '5.', 'NaN', 'Infinity', '0x10', '1.2.3', '9'.repeat(100)]) {
      expect(() => parseMoney(bad, 'USD'), bad).toThrow();
    }
  });
  it('round-trips format(parse(x)) for canonical inputs', () => {
    for (const [s, c] of [
      ['12.34', 'USD'],
      ['-0.05', 'USD'],
      ['0.00', 'USD'],
      ['7', 'JPY'],
      ['21000000.00000000', 'BTC'],
      ['1.000', 'BHD'],
    ] as const) {
      expect(formatMoney(parseMoney(s, c))).toBe(s);
    }
  });
  it('formats padded fractions', () => {
    expect(formatMoney(money(5n, 'USD'))).toBe('0.05');
    expect(formatMoney(money(-5n, 'USD'))).toBe('-0.05');
    expect(formatMoney(money(1n, 'BTC'))).toBe('0.00000001');
  });
  it('supports uint256-scale magnitudes without precision loss', () => {
    const big = (2n ** 256n - 1n).toString();
    expect(parseMinorUnits(big, 'BTC').amount).toBe(2n ** 256n - 1n);
  });
});

describe('arithmetic', () => {
  it('refuses to mix currencies', () => {
    expect(() => add(parseMoney('1', 'USD'), parseMoney('1', 'EUR'))).toThrow(/mismatch/);
    expect(() => compare(parseMoney('1', 'USD'), parseMoney('1', 'EUR'))).toThrow(/mismatch/);
  });
  it('adds and subtracts exactly (0.1 + 0.2 === 0.3)', () => {
    const r = add(parseMoney('0.10', 'USD'), parseMoney('0.20', 'USD'));
    expect(formatMoney(r)).toBe('0.30');
    expect(formatMoney(subtract(r, parseMoney('0.30', 'USD')))).toBe('0.00');
  });
});

describe('divRound', () => {
  const cases: Array<[bigint, bigint, RoundingMode, bigint]> = [
    [5n, 2n, 'HALF_EVEN', 2n],
    [7n, 2n, 'HALF_EVEN', 4n],
    [-5n, 2n, 'HALF_EVEN', -2n],
    [-7n, 2n, 'HALF_EVEN', -4n],
    [5n, 2n, 'HALF_UP', 3n],
    [-5n, 2n, 'HALF_UP', -3n],
    [7n, 3n, 'DOWN', 2n],
    [-7n, 3n, 'DOWN', -2n],
    [7n, 3n, 'UP', 3n],
    [-7n, 3n, 'UP', -3n],
    [7n, 3n, 'FLOOR', 2n],
    [-7n, 3n, 'FLOOR', -3n],
    [7n, 3n, 'CEIL', 3n],
    [-7n, 3n, 'CEIL', -2n],
    [8n, 3n, 'HALF_EVEN', 3n],
    [6n, 4n, 'HALF_EVEN', 2n],
    [10n, 4n, 'HALF_EVEN', 2n],
    [5n, -2n, 'HALF_UP', -3n],
    [6n, 3n, 'UP', 2n],
  ];
  it.each(cases)('divRound(%s, %s, %s) = %s', (n, d, m, want) => {
    expect(divRound(n, d, m)).toBe(want);
  });
  it('throws on division by zero', () => {
    expect(() => divRound(1n, 0n, 'DOWN')).toThrow();
  });
  it('randomized: result is within 1 of the true quotient and FLOOR <= q <= CEIL', () => {
    const r = rng(42);
    for (let i = 0; i < 5000; i++) {
      const n = randBig(r, 1e12);
      let d = randBig(r, 1e6);
      if (d === 0n) d = 7n;
      const floor = divRound(n, d, 'FLOOR');
      const ceil = divRound(n, d, 'CEIL');
      // Normalise to a positive divisor and check floor*d <= n < (floor+1)*d exactly.
      const [nn, dd] = d < 0n ? [-n, -d] : [n, d];
      expect(floor * dd <= nn && nn < (floor + 1n) * dd).toBe(true);
      expect(ceil - floor <= 1n).toBe(true);
      for (const m of ['HALF_EVEN', 'HALF_UP', 'DOWN', 'UP'] as const) {
        const q = divRound(n, d, m);
        expect(q >= floor && q <= ceil).toBe(true);
      }
    }
  });
});

describe('FX conversion', () => {
  const now = new Date('2026-12-11T12:00:00Z');
  const rate = { base: 'USD', quote: 'ZAR', rate: '18.4523', source: 'test-fixture', observedAt: new Date('2026-12-11T11:59:00Z') };
  const fresh = { now, maxAgeMs: 5 * 60_000 };

  it('converts with exact rational arithmetic', () => {
    // 100.00 USD * 18.4523 = 1845.23 ZAR exactly
    expect(formatMoney(convert(parseMoney('100.00', 'USD'), rate, 'HALF_EVEN', fresh))).toBe('1845.23');
    // 0.01 USD * 18.4523 = 0.184523 -> 0.18
    expect(formatMoney(convert(parseMoney('0.01', 'USD'), rate, 'HALF_EVEN', fresh))).toBe('0.18');
    expect(formatMoney(convert(parseMoney('0.01', 'USD'), rate, 'CEIL', fresh))).toBe('0.19');
  });
  it('handles exponent differences (USD -> JPY, BTC -> USD)', () => {
    const jpy = { ...rate, quote: 'JPY', rate: '151.235' };
    expect(formatMoney(convert(parseMoney('10.00', 'USD'), jpy, 'HALF_EVEN', fresh))).toBe('1512');
    const btc = { ...rate, base: 'BTC', quote: 'USD', rate: '97000.5' };
    expect(formatMoney(convert(parseMoney('0.00100000', 'BTC'), btc, 'HALF_EVEN', fresh))).toBe('97.00');
  });
  it('fails closed on stale, future-dated, or mismatched rates', () => {
    expect(() => convert(parseMoney('1', 'USD'), { ...rate, observedAt: new Date('2026-12-11T10:00:00Z') }, 'HALF_EVEN', fresh)).toThrow(/old/);
    expect(() => convert(parseMoney('1', 'USD'), { ...rate, observedAt: new Date('2026-12-11T13:00:00Z') }, 'HALF_EVEN', fresh)).toThrow(/future/);
    expect(() => convert(parseMoney('1', 'EUR'), rate, 'HALF_EVEN', fresh)).toThrow(/mismatch/);
  });
  it('rejects malformed rates', () => {
    for (const bad of ['0', '-1', '1e3', 'abc', '']) expect(() => parseDecimalRational(bad)).toThrow();
  });
});

describe('fees and allocation', () => {
  it('computes basis point fees with explicit rounding and bounds', () => {
    const amt = parseMoney('1234.56', 'USD');
    expect(formatMoney(calculateBasisPointFee(amt, { bps: 25, rounding: 'HALF_EVEN' }))).toBe('3.09'); // 3.0864
    expect(formatMoney(calculateBasisPointFee(amt, { bps: 25, rounding: 'DOWN' }))).toBe('3.08');
    expect(formatMoney(calculateBasisPointFee(parseMoney('1.00', 'USD'), { bps: 25, rounding: 'HALF_EVEN', minimum: parseMoney('0.50', 'USD') }))).toBe('0.50');
    expect(formatMoney(calculateBasisPointFee(amt, { bps: 1000, rounding: 'HALF_EVEN', maximum: parseMoney('50', 'USD') }))).toBe('50.00');
    expect(() => calculateBasisPointFee(amt, { bps: 2.5, rounding: 'DOWN' })).toThrow();
    expect(() => calculateBasisPointFee(amt, { bps: 25, rounding: 'DOWN', minimum: parseMoney('1', 'EUR') })).toThrow(/mismatch/);
  });
  it('allocates without losing or creating a single minor unit', () => {
    const parts = allocate(parseMoney('100.00', 'USD'), [1n, 1n, 1n]);
    expect(parts.map(formatMoney)).toEqual(['33.34', '33.33', '33.33']);
    const r = rng(7);
    for (let i = 0; i < 2000; i++) {
      const total = BigInt(Math.floor(r() * 1e9));
      const weights = Array.from({ length: 1 + Math.floor(r() * 6) }, () => BigInt(Math.floor(r() * 100)));
      if (weights.every((w) => w === 0n)) weights[0] = 1n;
      const out = allocate(money(total, 'USD'), weights);
      expect(out.reduce((s, m) => s + m.amount, 0n)).toBe(total);
      out.forEach((m, k) => {
        if (weights[k] === 0n) expect(m.amount).toBe(0n);
      });
    }
  });
});
