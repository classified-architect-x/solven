export type DecimalMark = '.' | ',';

/** Longer than any amount a bank writes. Keeps hostile input cheap to refuse. */
const MAX_LENGTH = 60;

/** `12.30`, `-12,3` or `+12`: the way OFX, camt.053 and MT940 write amounts. Never rounds. */
export function plainAmount(raw: string | undefined, exponent: number): bigint | null {
  const m = raw && raw.length <= MAX_LENGTH ? /^\s*([+-])?(\d*)(?:[.,](\d*))?\s*$/.exec(raw) : null;
  if (!m || !(m[2] || m[3])) return null;
  return toMinor(m[2] ?? '', m[3] ?? '', exponent, m[1] === '-');
}

function toMinor(whole: string, part: string, exponent: number, negative: boolean): bigint | null {
  if (/[1-9]/.test(part.slice(exponent))) return null; // finer than the currency allows
  const value = BigInt(whole || '0') * 10n ** BigInt(exponent) + BigInt(part.slice(0, exponent).padEnd(exponent, '0') || '0');
  return negative ? -value : value;
}

// An amount as people write it: (1 234.50), R1,234.50-, 1.234,50 EUR, 99.00 CR
const WRITTEN = /^(\()?\s*([+-])?\s*(?:\p{Sc}|[a-z]{1,3})?\s*([+-])?\s*(\d[\d.,' ]*|[.,]\d+)\s*(?:\p{Sc}|[a-z]{3})?\s*([+-]|cr|dr|c|d)?\s*(\))?$/iu;
const GROUPED = /^\d*$|^\d{1,3}([.,' ])(?:\d{2,3}\1)*\d{3}$/;

function shapeOf(raw: string): { digits: string; negative: boolean } | null {
  if (raw.length > MAX_LENGTH) return null;
  const tidy = raw
    .replace(/[    ]/g, ' ')
    .replace(/[−–]/g, '-')
    .replace(/’/g, "'")
    .trim();
  const m = WRITTEN.exec(tidy);
  if (!m || Boolean(m[1]) !== Boolean(m[6])) return null;
  const signs = new Set<boolean>(); // true: minus
  if (m[1]) signs.add(true);
  for (const mark of [m[2], m[3], m[5]]) if (mark) signs.add(/^(?:-|dr|d)$/i.test(mark));
  if (signs.size > 1) return null; // contradicts itself, as in "-10.00 CR"
  return { digits: (m[4] as string).trim(), negative: signs.has(true) };
}

export function writtenAmount(raw: string, exponent: number, decimal: DecimalMark): bigint | null {
  const shape = shapeOf(raw);
  if (!shape) return null;
  const { digits, negative } = shape;
  const at = digits.indexOf(decimal);
  const whole = at < 0 ? digits : digits.slice(0, at);
  const part = at < 0 ? '' : digits.slice(at + 1);
  if (!/^\d*$/.test(part) || !GROUPED.test(whole)) return null;
  return toMinor(whole.replace(/\D/g, ''), part, exponent, negative);
}

/**
 * Which mark separates the cents, judged from every amount in the file together.
 * Null when they allow both, as "1,234" does: then a person must say.
 */
export function decimalMarkOf(values: readonly string[]): DecimalMark | null {
  const seen = new Set<DecimalMark>();
  let unclear = false;
  for (const value of values) {
    const digits = shapeOf(value)?.digits;
    const marks = digits?.replace(/[^.,]/g, '');
    if (!digits || !marks) continue;
    const last = marks.at(-1) as DecimalMark;
    const other = last === '.' ? ',' : '.';
    const at = digits.lastIndexOf(last);
    if (marks.includes(other)) seen.add(last);
    else if (marks.length > 1) seen.add(other);
    else if (digits.length - at - 1 === 3 && /^[1-9]\d{0,2}$/.test(digits.slice(0, at))) unclear = true;
    else seen.add(last);
  }
  if (seen.size > 1) return null;
  const [found] = seen;
  return found ?? (unclear ? null : '.');
}

export type DateOrder = 'YMD' | 'DMY' | 'MDY';

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const LONG_MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const monthOf = (name: string) => {
  const n = name.toLowerCase();
  const i = LONG_MONTHS.indexOf(n === 'sept' ? 'september' : n);
  return 1 + (i >= 0 ? i : MONTHS.indexOf(n));
};

/** A real calendar day, or null. */
export function isoDate(year: number, month: number, day: number): string | null {
  const y = year < 100 ? 2000 + year : year;
  const d = new Date(Date.UTC(y, month - 1, day));
  if (y < 1990 || d.getUTCFullYear() !== y || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null;
  return d.toISOString().slice(0, 10);
}

export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}
export const daysBetween = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) / 86_400_000;

const TIME = '(?:(?:T|,?\\s+)\\d{1,2}:\\d{2}[^\\n]{0,24})?$';
const COMPACT = new RegExp(`^((?:19|20)\\d{2})(\\d{2})(\\d{2})${TIME}`);
const YEAR_FIRST = new RegExp(`^(\\d{4})[-/. ](\\d{1,2})[-/. ](\\d{1,2})${TIME}`);
const NUMBERS = new RegExp(`^(\\d{1,2})[-/. ](\\d{1,2})[-/. ](\\d{4}|\\d{2})${TIME}`);
const DAY_NAME_YEAR = new RegExp(`^(\\d{1,2})[-/. ]{0,2}([a-z]{3,9})[-/., ]{0,2}(\\d{4}|\\d{2})${TIME}`, 'i');
const NAME_DAY_YEAR = new RegExp(`^([a-z]{3,9})[-/. ]{1,2}(\\d{1,2})[-/., ]{1,2}(\\d{4})${TIME}`, 'i');

export function writtenDate(raw: string, order: DateOrder | null): string | null {
  const text = raw.trim();
  if (text.length > MAX_LENGTH) return null;
  let m = COMPACT.exec(text) ?? YEAR_FIRST.exec(text);
  if (m) return isoDate(Number(m[1]), Number(m[2]), Number(m[3]));
  m = DAY_NAME_YEAR.exec(text);
  if (m) return isoDate(Number(m[3]), monthOf(m[2] as string), Number(m[1]));
  m = NAME_DAY_YEAR.exec(text);
  if (m) return isoDate(Number(m[3]), monthOf(m[1] as string), Number(m[2]));
  m = order ? NUMBERS.exec(text) : null;
  if (!m) return null;
  const [a, b, c] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (order === 'YMD') return (m[3] as string).length === 2 ? isoDate(a, b, c) : null;
  return order === 'DMY' ? isoDate(c, b, a) : isoDate(c, a, b);
}

export const looksLikeDate = (raw: string) => writtenDate(raw, null) !== null || NUMBERS.test(raw.trim());

/**
 * Which way round the dates are, judged from every date in the file together: one
 * order must make all of them real days that are not in the future. Null when more
 * than one order does, as for "03/04/2026": then a person must say.
 */
export function dateOrderOf(values: readonly string[], latest: string): DateOrder | null {
  const numeric = values.filter((v) => NUMBERS.test(v.trim()) && writtenDate(v, null) === null);
  if (!numeric.length) return 'YMD';
  const fits = (order: DateOrder) =>
    numeric.every((v) => {
      const d = writtenDate(v, order);
      return d !== null && d <= latest;
    });
  const [dmy, mdy] = [fits('DMY'), fits('MDY')];
  if (dmy && mdy) return null;
  return dmy ? 'DMY' : mdy ? 'MDY' : fits('YMD') ? 'YMD' : null;
}
