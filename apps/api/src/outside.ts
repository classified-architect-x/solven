/** A service outside SOLVEN did not answer, or not in a way that can be used. */
export class OutsideUnavailable extends Error {
  override readonly name: string = 'OutsideUnavailable';
}

export interface OutsideAnswer {
  readonly status: number;
  readonly text: string;
}

interface AskOptions {
  /** How the service is called in messages. */
  readonly name: string;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  readonly signal?: AbortSignal | undefined;
}

/**
 * One request to a service outside SOLVEN, with limits on time and size. Redirects
 * are refused, because one could lead the request, and the keys in it, elsewhere.
 */
export async function askOutside(url: string, init: RequestInit, { name, timeoutMs = 10_000, maxBytes = 8 * 1024 * 1024, signal }: AskOptions): Promise<OutsideAnswer> {
  const timeout = AbortSignal.timeout(timeoutMs);
  let res: Response;
  try {
    res = await fetch(url, { ...init, redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  } catch {
    throw new OutsideUnavailable(`${name} could not be reached`);
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const chunk of res.body ?? []) {
      size += chunk.length;
      if (size > maxBytes) break;
      chunks.push(chunk);
    }
  } catch {
    throw new OutsideUnavailable(`${name} stopped answering`);
  }
  if (size > maxBytes) throw new OutsideUnavailable(`${name} sent an answer that is too large`);
  return { status: res.status, text: Buffer.concat(chunks).toString('utf8') };
}

/** Read JSON with every number as the text it was sent as, so that no amount passes through binary rounding. */
export function parseExactly(text: string): unknown {
  const keepText = (_key: string, value: unknown, context?: { source?: string }) => (typeof value === 'number' ? (context?.source ?? String(value)) : value);
  return JSON.parse(text, keepText as (key: string, value: unknown) => unknown);
}
