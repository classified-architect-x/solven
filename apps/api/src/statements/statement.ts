import { type StatementFormat, unreadable } from './file.js';

export interface StatementLine {
  /** The day the bank booked it, as YYYY-MM-DD. */
  readonly date: string;
  /** Minor units. Plus: money came in. Minus: money went out. */
  readonly amount: bigint;
  readonly description: string;
  /** The bank's own number for it, when the file gives one. */
  readonly bankId?: string | undefined;
  readonly balanceAfter?: bigint | undefined;
}

export interface Statement {
  readonly format: StatementFormat;
  /** The bank account number, as the bank wrote it. */
  readonly account?: string | undefined;
  readonly currency?: string | undefined;
  readonly from?: string | undefined;
  readonly to?: string | undefined;
  readonly opening?: bigint | undefined;
  readonly closing?: { readonly amount: bigint; readonly on: string } | undefined;
  /** The bank's own balances prove that no line of this file is missing or misread. */
  readonly checked: boolean;
  /** Oldest first. */
  readonly lines: readonly StatementLine[];
  /** What was left out and why, for people to read. */
  readonly notes: readonly string[];
}

export interface ReadContext {
  readonly currency: string;
  readonly exponent: number;
  /** The bank account these statements belong to, once known. */
  readonly account?: string | undefined;
  readonly today: string;
}

export const sum = (lines: readonly { amount: bigint }[]) => lines.reduce((total, l) => total + l.amount, 0n);

/** Files list lines either way round. Lines of one day keep the order the bank gave them. */
export function oldestFirst(lines: StatementLine[]): void {
  if ((lines[0]?.date ?? '') > (lines.at(-1)?.date ?? '')) lines.reverse();
  lines.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

export const bareAccount = (account: string) => account.replace(/[^A-Za-z0-9]/g, '').toUpperCase();

/** One format may give the full international number and another only its last part. */
export function sameBankAccount(a: string, b: string): boolean {
  const [x, y] = [bareAccount(a), bareAccount(b)];
  if (x === y) return true;
  const [short, long] = x.length < y.length ? [x, y] : [y, x];
  return short.length >= 6 && long.endsWith(short);
}

export const hint = (account: string) => bareAccount(account).slice(-4);

/** Refuses a statement whose own balances do not fit its lines. */
export function assertAddsUp(s: Statement, what = 'this file'): void {
  if (s.opening === undefined || !s.closing) return;
  if (s.opening + sum(s.lines) !== s.closing.amount)
    throw unreadable(
      `The balances in ${what} do not add up: the opening balance and the lines do not give the closing balance. The file may be damaged or incomplete, so nothing was imported.`,
    );
}

/**
 * A file can hold one statement for each day or page. Join them into one, but only
 * when they are for the same account and each begins exactly where the last one ended.
 */
export function combine(parts: readonly Statement[], ctx: ReadContext): Statement {
  if (!parts.length) throw unreadable('There is no statement in this file.');
  const accounts = new Map(parts.flatMap((p) => (p.account ? [[bareAccount(p.account), p.account]] : [])) as [string, string][]);
  let chosen = [...parts];
  if (accounts.size > 1) {
    const { account } = ctx;
    chosen = account ? chosen.filter((p) => p.account && sameBankAccount(p.account, account)) : [];
    if (!chosen.length) {
      const endings = [...accounts.keys()].map((a) => a.slice(-4)).join(', ');
      throw unreadable(`This file holds statements for ${accounts.size} bank accounts, ending in ${endings}. Download one account at a time.`);
    }
  }
  for (const p of chosen) {
    if (p.currency && p.currency !== ctx.currency) throw unreadable(`This statement is in ${p.currency}, but the account in SOLVEN is in ${ctx.currency}.`);
    assertAddsUp(p);
  }
  const start = (p: Statement) => p.from ?? p.lines[0]?.date ?? p.closing?.on ?? '';
  chosen.sort((a, b) => (start(a) < start(b) ? -1 : start(a) > start(b) ? 1 : 0));
  for (const [i, next] of chosen.entries()) {
    const before = chosen[i - 1];
    if (before?.closing && next.opening !== undefined && before.closing.amount !== next.opening)
      throw unreadable(`Part of the period is missing from this file: the statement that starts on ${start(next)} does not begin where the one before it ended.`);
  }
  const [first, last] = [chosen[0] as Statement, chosen.at(-1) as Statement];
  const all = chosen.flatMap((p) => p.lines);
  const lines = all.filter((l) => l.amount !== 0n);
  const notes = new Set(chosen.flatMap((p) => p.notes));
  if (lines.length < all.length) notes.add('Lines with an amount of zero were left out.');
  return {
    format: first.format,
    account: first.account,
    currency: first.currency,
    from: first.from,
    to: last.to,
    opening: first.opening,
    closing: last.closing,
    checked: chosen.every((p) => p.checked),
    lines,
    notes: [...notes],
  };
}
