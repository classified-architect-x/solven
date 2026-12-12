/** A line the bank shows that no ledger line explains yet. */
export interface BankItem {
  readonly id: string;
  readonly date: string;
  /** Plus: money came in. */
  readonly amount: bigint;
  readonly description: string;
  /** What was in the account before the first statement began. */
  readonly opening: boolean;
}

/** A line of the same account in the ledger that no statement shows yet. Plus: a debit. */
export interface BookItem {
  readonly id: string;
  readonly entryId: string;
  readonly reversesEntryId: string | null;
  readonly date: string;
  readonly amount: bigint;
  /** The payment's own reference and the provider's, if there are any. */
  readonly references: readonly string[];
}

export interface Match {
  readonly bank: readonly string[];
  readonly book: readonly string[];
}

/** How far apart the bank's day and the ledger's day of one movement may lie. */
export const NEAR_DAYS = 7;
const REFERENCE_DAYS = 30;
/** Beyond this, references are not compared and a person chooses. */
const MOST_COMPARED = 1_000_000;

const dayOf = (date: string) => Date.parse(date) / 86_400_000;

interface Days<T> {
  readonly items: readonly T[];
  readonly days: readonly number[];
}
function byDay<T extends { date: string }>(items: readonly T[]): Days<T> {
  const sorted = [...items].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return { items: sorted, days: sorted.map((i) => dayOf(i.date)) };
}
/** Items at most `within` days from `day`. Two are enough to know that there is a choice. */
function around<T>(list: Days<T>, day: number, within: number, most = Number.POSITIVE_INFINITY): T[] {
  let [low, high] = [0, list.days.length];
  while (low < high) {
    const middle = (low + high) >> 1;
    if ((list.days[middle] as number) < day - within) low = middle + 1;
    else high = middle;
  }
  const found: T[] = [];
  for (let i = low; i < list.items.length && (list.days[i] as number) <= day + within && found.length < most; i++) found.push(list.items[i] as T);
  return found;
}

const letters = (text: string) => text.toUpperCase().replace(/[^\p{L}\p{N}]+/gu, '');

const byAmount = <T extends { amount: bigint }>(items: readonly T[]) => {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const group = groups.get(item.amount.toString());
    if (group) group.push(item);
    else groups.set(item.amount.toString(), [item]);
  }
  return groups;
};

/**
 * Pairs that leave no room for doubt. Amounts must be equal to the cent, and neither
 * side may have a second partner that would fit as well. Anything else waits for a person.
 */
export function certainMatches(bank: readonly BankItem[], book: readonly BookItem[]): Match[] {
  const matches: Match[] = [];
  const done = new Set<string>();
  const take = (bankItems: readonly BankItem[], bookItems: readonly BookItem[]) => {
    matches.push({ bank: bankItems.map((b) => b.id), book: bookItems.map((b) => b.id) });
    for (const b of bankItems) done.add(`bank:${b.id}`);
    for (const b of bookItems) done.add(`book:${b.id}`);
  };
  const openBank = () => bank.filter((b) => !done.has(`bank:${b.id}`));
  const openBook = () => book.filter((b) => !done.has(`book:${b.id}`));

  // An entry and its reversal cancel out, so the bank never shows either.
  const entries = new Map<string, BookItem[]>();
  for (const b of book) entries.set(b.entryId, [...(entries.get(b.entryId) ?? []), b]);
  for (const reversal of book) {
    const original = reversal.reversesEntryId ? entries.get(reversal.reversesEntryId) : undefined;
    const pair = original?.find((o) => o.amount === -reversal.amount && !done.has(`book:${o.id}`));
    if (pair) take([], [pair, reversal]);
  }

  // The balance the first statement began with is what the ledger had recorded before that day.
  const opening = bank.find((b) => b.opening);
  if (opening) {
    const earlier = openBook().filter((b) => b.date < opening.date);
    const same = openBook().filter((b) => b.amount === opening.amount);
    if (earlier.length && earlier.reduce((t, b) => t + b.amount, 0n) === opening.amount) take([opening], earlier);
    else if (same.length === 1) take([opening], same);
  }

  const pairOff = (within: number, mentions?: (a: BankItem, b: BookItem) => boolean) => {
    const books = byAmount(openBook());
    for (const [amount, group] of byAmount(openBank().filter((b) => !b.opening))) {
      const others = books.get(amount);
      if (!others || (mentions && group.length * others.length > MOST_COMPARED)) continue;
      const [left, right] = [byDay(group), byDay(others)];
      const partners = mentions ? (a: BankItem) => around(right, dayOf(a.date), within).filter((b) => mentions(a, b)) : (a: BankItem) => around(right, dayOf(a.date), within, 2);
      const rivals = mentions ? (b: BookItem) => around(left, dayOf(b.date), within).filter((a) => mentions(a, b)) : (b: BookItem) => around(left, dayOf(b.date), within, 2);
      const pairs: [BankItem, BookItem][] = [];
      for (const a of group) {
        const [only, second] = partners(a);
        if (only && !second && rivals(only).length === 1) pairs.push([a, only]);
      }
      for (const [a, b] of pairs) take([a], [b]);
    }
  };
  const text = new Map(bank.map((b) => [b.id, letters(b.description)]));
  const mentions = (a: BankItem, b: BookItem) =>
    b.references.some((r) => {
      const wanted = letters(r);
      return wanted.length >= 6 && /\d/.test(wanted) && (text.get(a.id) as string).includes(wanted);
    });
  pairOff(REFERENCE_DAYS, mentions);
  pairOff(NEAR_DAYS);
  return matches;
}

/** Ledger lines of the same amount, nearest day first, for a person to choose from. */
export function candidatesFor<T extends BookItem>(items: readonly BankItem[], book: readonly T[], limit = 5): Map<string, T[]> {
  const books = byAmount(book);
  return new Map(
    items.map((item) => {
      const distance = (b: T) => Math.abs(dayOf(b.date) - dayOf(item.date));
      const same = books.get(item.amount.toString()) ?? [];
      return [item.id, [...same].sort((a, b) => distance(a) - distance(b)).slice(0, limit)];
    }),
  );
}
