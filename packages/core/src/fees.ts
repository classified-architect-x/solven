import { InvalidAmountError } from './errors.js';
import { money, assertSameCurrency, type Money } from './money.js';
import { divRound, type RoundingMode } from './rounding.js';

export interface BasisPointFee {
  /** 1 bp = 0.01%. Integer only. */
  readonly bps: number;
  readonly rounding: RoundingMode;
  readonly minimum?: Money;
  readonly maximum?: Money;
}

export function calculateBasisPointFee(amount: Money, fee: BasisPointFee): Money {
  if (!Number.isInteger(fee.bps) || fee.bps < 0 || fee.bps > 10_000) {
    throw new InvalidAmountError(`bps must be an integer in [0, 10000], got ${fee.bps}`);
  }
  if (amount.amount < 0n) throw new InvalidAmountError('fee base must be non-negative');
  let value = divRound(amount.amount * BigInt(fee.bps), 10_000n, fee.rounding);
  if (fee.minimum) {
    assertSameCurrency(amount, fee.minimum);
    if (value < fee.minimum.amount) value = fee.minimum.amount;
  }
  if (fee.maximum) {
    assertSameCurrency(amount, fee.maximum);
    if (value > fee.maximum.amount) value = fee.maximum.amount;
  }
  return money(value, amount.currency);
}

/**
 * Split a non-negative amount by integer weights using the largest-remainder
 * method. The parts always sum exactly to the total; ties go to the earliest
 * index so the result is deterministic.
 */
export function allocate(total: Money, weights: readonly bigint[]): Money[] {
  if (total.amount < 0n) throw new InvalidAmountError('cannot allocate a negative amount');
  if (weights.length === 0) throw new InvalidAmountError('weights must be non-empty');
  if (weights.some((w) => w < 0n)) throw new InvalidAmountError('weights must be non-negative');
  const sum = weights.reduce((a, b) => a + b, 0n);
  if (sum === 0n) throw new InvalidAmountError('weights must not all be zero');

  const shares = weights.map((w) => (total.amount * w) / sum);
  const remainders = weights.map((w, i) => ({ i, r: (total.amount * w) % sum }));
  let leftover = total.amount - shares.reduce((a, b) => a + b, 0n);
  remainders.sort((a, b) => (a.r === b.r ? a.i - b.i : a.r > b.r ? -1 : 1));
  for (let k = 0; leftover > 0n; k++, leftover--) {
    const idx = remainders[k % remainders.length]!.i;
    shares[idx] = shares[idx]! + 1n;
  }
  return shares.map((s) => money(s, total.currency));
}
