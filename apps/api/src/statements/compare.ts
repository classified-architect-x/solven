import { createHash } from 'node:crypto';
import { daysBetween } from './numbers.js';
import type { StatementLine } from './statement.js';

export interface Marked extends StatementLine {
  /** Same fingerprint and occurrence: the same line of the same bank statement. */
  readonly fingerprint: string;
  readonly occurrence: number;
}

const NO_NUMBER = /^(?:0*|unknown|none|n\/?a|nonref|notprovided)$/i;

/**
 * Recognise lines that were imported before. Banks should number transactions, but
 * some reuse numbers, or write the same one everywhere. So numbers count only when
 * every line of the file has its own, and always together with the date and amount.
 */
export function mark(lines: readonly StatementLine[]): Marked[] {
  const ids = lines.map((l) => l.bankId ?? '');
  const numbered = new Set(ids).size === ids.length && !ids.some((id) => NO_NUMBER.test(id));
  const seen = new Map<string, number>();
  return lines.map((l) => {
    const identity = numbered
      ? ['id', l.date, l.amount.toString(), l.bankId]
      : ['text', l.date, l.amount.toString(), l.description.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ''), l.balanceAfter?.toString() ?? ''];
    const fingerprint = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
    const occurrence = (seen.get(fingerprint) ?? 0) + 1;
    seen.set(fingerprint, occurrence);
    return { ...l, fingerprint, occurrence };
  });
}

export interface Stored {
  readonly fingerprint: string;
  readonly occurrence: number;
  readonly date: string;
  readonly amount: bigint;
  readonly description: string;
  /** It came in a file of another format, which may use other words and another day for it. */
  readonly otherFormat: boolean;
}

export interface Comparison {
  readonly fresh: Marked[];
  readonly known: number;
  /** New by every sign except date and amount, which an earlier line already has. A person must say. */
  readonly suspected: { readonly line: Marked; readonly like: Stored }[];
}

const NEAR_DAYS = 3;

/** `coveredTo`: the last day that earlier imports already covered. */
export function compare(incoming: readonly Marked[], stored: readonly Stored[], coveredTo: string | null): Comparison {
  const key = (l: { fingerprint: string; occurrence: number }) => `${l.fingerprint}:${l.occurrence}`;
  const inFile = new Set(incoming.map(key));
  const before = new Set(stored.map(key));
  const unclaimed = new Map<string, Stored[]>();
  for (const s of stored) {
    if (inFile.has(key(s))) continue;
    const same = unclaimed.get(s.amount.toString());
    if (same) same.push(s);
    else unclaimed.set(s.amount.toString(), [s]);
  }
  const fresh: Marked[] = [];
  const suspected: Comparison['suspected'] = [];
  let known = 0;
  for (const line of incoming) {
    if (before.has(key(line))) {
      known++;
      continue;
    }
    const others = unclaimed.get(line.amount.toString()) ?? [];
    // Files of one format agree on the day of a line, so after the covered period every line is new.
    const covered = coveredTo !== null && line.date <= coveredTo;
    let best = -1;
    for (const [i, s] of others.entries()) {
      if (!covered && !s.otherFormat) continue;
      const distance = daysBetween(s.date, line.date);
      if (distance <= NEAR_DAYS && (best < 0 || distance < daysBetween((others[best] as Stored).date, line.date))) best = i;
    }
    if (best >= 0) suspected.push({ line, like: others.splice(best, 1)[0] as Stored });
    else fresh.push(line);
  }
  return { fresh, known, suspected };
}
