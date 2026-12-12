/**
 * Integer division with an explicit rounding mode. All authoritative money
 * arithmetic in SOLVEN is integer (bigint) arithmetic on minor units; any
 * division must state how it rounds.
 */
export type RoundingMode =
  | 'HALF_EVEN' // banker's rounding
  | 'HALF_UP' // half away from zero
  | 'DOWN' // toward zero (truncate)
  | 'UP' // away from zero
  | 'FLOOR' // toward -infinity
  | 'CEIL'; // toward +infinity

export function divRound(numerator: bigint, denominator: bigint, mode: RoundingMode): bigint {
  if (denominator === 0n) throw new RangeError('Division by zero');
  let n = numerator;
  let d = denominator;
  if (d < 0n) {
    n = -n;
    d = -d;
  }
  const q = n / d; // truncates toward zero
  const r = n % d; // same sign as n
  if (r === 0n) return q;
  const away = n < 0n ? q - 1n : q + 1n;
  const twiceAbsR = (r < 0n ? -r : r) * 2n;
  switch (mode) {
    case 'DOWN':
      return q;
    case 'UP':
      return away;
    case 'FLOOR':
      return n < 0n ? q - 1n : q;
    case 'CEIL':
      return n > 0n ? q + 1n : q;
    case 'HALF_UP':
      return twiceAbsR >= d ? away : q;
    case 'HALF_EVEN':
      if (twiceAbsR > d) return away;
      if (twiceAbsR < d) return q;
      return q % 2n === 0n ? q : away;
  }
}

export function pow10(exp: number): bigint {
  if (!Number.isInteger(exp) || exp < 0) throw new RangeError(`Invalid exponent ${exp}`);
  return 10n ** BigInt(exp);
}
