import { unreadable } from './file.js';

/**
 * A small reader for the two kinds of tagged files banks produce: XML, and the
 * older OFX style in which values have no end tags. It knows no document types,
 * no entities beyond the five standard ones and no outside references, so the
 * usual attacks with XML files have nothing to work on.
 */
export interface Element {
  readonly name: string;
  readonly attributes: Readonly<Record<string, string>>;
  readonly children: Element[];
  text: string;
}

const MAX_DEPTH = 64;
const MAX_TAG = 4_000;
const MAX_ELEMENTS = 500_000;
const ENTITIES: Readonly<Record<string, string>> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/** Turns codes such as &amp; back into the characters they stand for. */
export const unescaped = (text: string) =>
  text.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]{2,4}));/gi, (whole, dec?: string, hex?: string, name?: string) => {
    if (name) return ENTITIES[name.toLowerCase()] ?? whole;
    const code = dec ? Number(dec) : Number.parseInt(hex as string, 16);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ' ';
  });

export function parseMarkup(text: string, style: 'xml' | 'ofx'): Element {
  const damaged = () => unreadable('This file is damaged or incomplete. Download it again.');
  const nameOf = (raw: string) => (style === 'ofx' ? raw.toUpperCase() : raw.slice(raw.indexOf(':') + 1));
  // In the older OFX style, a tag that is closed nowhere in the file holds a plain value.
  const closed = new Set(style === 'ofx' ? [...text.matchAll(/<\/([\w.:-]+)\s*>/g)].map((m) => nameOf(m[1] as string)) : []);
  if (style === 'ofx' && !closed.has('OFX')) throw damaged(); // cut off before its end
  const root: Element = { name: '', attributes: {}, children: [], text: '' };
  const open: Element[] = [root];
  const top = () => open.at(-1) as Element;
  let at = 0;
  let elements = 0;
  while (at < text.length) {
    const start = text.indexOf('<', at);
    top().text += unescaped(text.slice(at, start < 0 ? undefined : start));
    if (start < 0) break;
    if (text.startsWith('<!--', start) || text.startsWith('<![CDATA[', start) || text.startsWith('<?', start)) {
      const [skip, ending] = text[start + 1] === '?' ? [2, '?>'] : text[start + 2] === '-' ? [4, '-->'] : [9, ']]>'];
      const stop = text.indexOf(ending, start + skip);
      if (stop < 0) throw damaged();
      if (skip === 9) top().text += text.slice(start + skip, stop);
      at = stop + ending.length;
      continue;
    }
    if (text[start + 1] === '!') throw unreadable('This file defines its own document type, which no bank statement needs. It was refused.');
    const end = text.indexOf('>', start);
    if (end < 0 || end - start > MAX_TAG) throw damaged();
    const tag = text.slice(start + 1, end);
    at = end + 1;
    const m = /^(\/?)([A-Za-z_][\w.:-]*)([\s\S]*)$/.exec(tag);
    if (!m) throw damaged();
    const name = nameOf(m[2] as string);
    if (m[1]) {
      // Values left open in the older style end where their parent does.
      while (style === 'ofx' && top().name !== name && !top().children.length && open.length > 2) open.pop();
      if (top().name !== name) throw damaged();
      open.pop();
      continue;
    }
    if (style === 'ofx' && top().text.trim() && !top().children.length) open.pop();
    if (!open.length || open.length > MAX_DEPTH || ++elements > MAX_ELEMENTS) throw damaged();
    const rest = m[3] as string;
    const element: Element = { name, attributes: attributesOf(rest), children: [], text: '' };
    top().children.push(element);
    if (style === 'ofx' && !closed.has(name)) {
      const stop = text.indexOf('<', at);
      element.text = unescaped(text.slice(at, stop < 0 ? undefined : stop));
      at = stop < 0 ? text.length : stop;
    } else if (!rest.endsWith('/')) open.push(element);
  }
  if (open.length !== 1) throw damaged();
  return root;
}

function attributesOf(text: string): Record<string, string> {
  const found: Record<string, string> = {};
  for (const m of text.matchAll(/([\w.:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) found[m[1] as string] = unescaped(m[2] ?? m[3] ?? '');
  return found;
}

/** Follow a path of names, one step for each, and return every element at its end. */
export function all(from: Element | undefined, path: string): Element[] {
  let found = from ? [from] : [];
  for (const name of path.split('/')) found = found.flatMap((e) => e.children.filter((c) => c.name === name));
  return found;
}
export const one = (from: Element | undefined, path: string): Element | undefined => all(from, path)[0];
export const value = (from: Element | undefined, path: string): string | undefined => one(from, path)?.text.trim() || undefined;

/** Every element with this name, at any depth. */
export function anywhere(from: Element, name: string): Element[] {
  const found: Element[] = [];
  const look = [from];
  for (let e = look.pop(); e; e = look.pop()) {
    if (e.name === name) found.push(e);
    for (const child of e.children) look.push(child);
  }
  return found.reverse();
}
