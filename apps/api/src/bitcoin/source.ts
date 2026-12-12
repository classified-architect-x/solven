import { z } from 'zod';

/** A source did not answer, or answered with something that cannot be trusted. Says nothing about a payment. */
export class SourceUnavailable extends Error {
  override readonly name = 'SourceUnavailable';
}
/** The network node refused to pass a transaction on. */
export class BroadcastRefused extends Error {
  override readonly name = 'BroadcastRefused';
}

export interface Placement {
  readonly confirmed: boolean;
  readonly height: number | null;
  readonly blockHash: string | null;
}
export interface SourceTransaction {
  readonly txid: string;
  readonly fee: bigint;
  readonly placement: Placement;
  readonly inputs: readonly { readonly txid: string; readonly vout: number }[];
  readonly outputs: readonly { readonly script: string; readonly value: bigint; readonly address: string | null }[];
}
export interface AddressActivity {
  readonly used: boolean;
  readonly confirmed: bigint;
  readonly pending: bigint;
}
export interface AddressCoin {
  readonly txid: string;
  readonly vout: number;
  readonly value: bigint;
  readonly placement: Placement;
}

/** Somewhere to read a Bitcoin network from. A new kind of source only has to implement this. */
export interface ChainSource {
  /** Shown to people, so that they know who was asked. */
  readonly name: string;
  tip(signal?: AbortSignal): Promise<{ height: number; hash: string; time: number }>;
  /** Satoshis per virtual byte, by the number of blocks one is willing to wait. */
  feeRates(signal?: AbortSignal): Promise<ReadonlyMap<number, number>>;
  transaction(txid: string, signal?: AbortSignal): Promise<SourceTransaction | null>;
  rawTransaction(txid: string, signal?: AbortSignal): Promise<string | null>;
  /** The transaction that spends this output, if any is known. */
  spender(txid: string, vout: number, signal?: AbortSignal): Promise<{ txid: string; placement: Placement } | null>;
  activity(address: string, signal?: AbortSignal): Promise<AddressActivity>;
  coins(address: string, signal?: AbortSignal): Promise<AddressCoin[]>;
  broadcast(rawHex: string, signal?: AbortSignal): Promise<void>;
}

const Txid = z.string().regex(/^[0-9a-f]{64}$/);
const Count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const Sats = Count.transform(BigInt);
const Status = z
  .object({ confirmed: z.boolean(), block_height: Count.nullish(), block_hash: Txid.nullish() })
  .refine((s) => !s.confirmed || (s.block_height != null && s.block_hash != null), 'a confirmed transaction must name its block')
  .transform(
    (s): Placement => (s.confirmed ? { confirmed: true, height: s.block_height ?? null, blockHash: s.block_hash ?? null } : { confirmed: false, height: null, blockHash: null }),
  );
const Block = z.object({ id: Txid, height: Count, timestamp: Count });
const Transaction = z.object({
  txid: Txid,
  fee: Sats,
  status: Status,
  vin: z.array(z.object({ txid: Txid, vout: Count })),
  vout: z.array(z.object({ scriptpubkey: z.string().regex(/^(?:[0-9a-f]{2})*$/), scriptpubkey_address: z.string().optional(), value: Sats })),
});
const Spend = z.union([z.object({ spent: z.literal(false) }), z.object({ spent: z.literal(true), txid: Txid, status: Status })]);
const Stats = z.object({ tx_count: Count, funded_txo_sum: Count, spent_txo_sum: Count });
const Address = z.object({ chain_stats: Stats, mempool_stats: Stats });
const Coins = z.array(z.object({ txid: Txid, vout: Count, value: Sats, status: Status })).max(5_000);
const Fees = z.record(z.string().regex(/^\d{1,4}$/), z.number().positive().max(1_000_000));

const REQUEST_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const RETRY_AFTER_MS = [400, 1_500];

/**
 * Reads a Bitcoin network through the Esplora HTTP interface, which can be run
 * on one's own node and is also offered publicly. Whatever it says is checked
 * for shape here, and for truth by the code that uses it.
 */
export class EsploraSource implements ChainSource {
  readonly name: string;
  readonly #base: string;

  constructor(base: string) {
    this.#base = base.replace(/\/+$/, '');
    this.name = new URL(base).host;
  }

  async tip(signal?: AbortSignal) {
    const hash = Txid.safeParse((await this.#text('/blocks/tip/hash', signal))?.trim());
    if (!hash.success) throw this.#nonsense('tip');
    const block = await this.#json(`/block/${hash.data}`, Block, signal);
    if (!block || block.id !== hash.data) throw this.#nonsense('block');
    return { height: block.height, hash: block.id, time: block.timestamp };
  }

  async feeRates(signal?: AbortSignal) {
    const fees = await this.#json('/fee-estimates', Fees, signal);
    if (!fees) throw this.#nonsense('fees');
    return new Map(Object.entries(fees).map(([blocks, rate]) => [Number(blocks), rate]));
  }

  async transaction(txid: string, signal?: AbortSignal): Promise<SourceTransaction | null> {
    const t = await this.#json(`/tx/${txid}`, Transaction, signal);
    if (!t) return null;
    if (t.txid !== txid) throw this.#nonsense('transaction');
    return {
      txid,
      fee: t.fee,
      placement: t.status,
      inputs: t.vin.map((i) => ({ txid: i.txid, vout: i.vout })),
      outputs: t.vout.map((o) => ({ script: o.scriptpubkey, value: o.value, address: o.scriptpubkey_address ?? null })),
    };
  }

  async rawTransaction(txid: string, signal?: AbortSignal) {
    const raw = (await this.#text(`/tx/${txid}/hex`, signal))?.trim();
    if (raw === undefined) return null;
    if (!/^(?:[0-9a-f]{2})+$/.test(raw)) throw this.#nonsense('raw transaction');
    return raw;
  }

  async spender(txid: string, vout: number, signal?: AbortSignal) {
    const spend = await this.#json(`/tx/${txid}/outspend/${vout}`, Spend, signal);
    if (!spend) throw this.#nonsense('spend');
    return spend.spent ? { txid: spend.txid, placement: spend.status } : null;
  }

  async activity(address: string, signal?: AbortSignal): Promise<AddressActivity> {
    const a = await this.#json(`/address/${address}`, Address, signal);
    if (!a) throw this.#nonsense('address');
    const net = (s: z.infer<typeof Stats>) => BigInt(s.funded_txo_sum) - BigInt(s.spent_txo_sum);
    return { used: a.chain_stats.tx_count + a.mempool_stats.tx_count > 0, confirmed: net(a.chain_stats), pending: net(a.mempool_stats) };
  }

  async coins(address: string, signal?: AbortSignal): Promise<AddressCoin[]> {
    const coins = await this.#json(`/address/${address}/utxo`, Coins, signal);
    if (!coins) throw this.#nonsense('coins');
    return coins.map((c) => ({ txid: c.txid, vout: c.vout, value: c.value, placement: c.status }));
  }

  /** Never repeated automatically: the caller looks the transaction up instead. */
  async broadcast(rawHex: string, signal?: AbortSignal): Promise<void> {
    const res = await this.#fetch('/tx', signal, { method: 'POST', body: rawHex, headers: { 'content-type': 'text/plain' } });
    const text = await this.#read(res);
    if (res.ok) return;
    if (res.status === 400) throw new BroadcastRefused(text.replace(/[^\x20-\x7e]/g, ' ').slice(0, 200));
    throw new SourceUnavailable(`${this.name} answered ${res.status}`);
  }

  async #json<S extends z.ZodType>(path: string, schema: S, signal?: AbortSignal): Promise<z.infer<S> | null> {
    const text = await this.#text(path, signal);
    if (text === undefined) return null;
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      throw this.#nonsense('answer');
    }
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw this.#nonsense('answer');
    return parsed.data;
  }

  /** The body, or undefined when the source says there is no such thing. */
  async #text(path: string, signal?: AbortSignal): Promise<string | undefined> {
    for (let attempt = 0; ; attempt++) {
      const wait = RETRY_AFTER_MS[attempt];
      try {
        const res = await this.#fetch(path, signal);
        if (res.ok) return await this.#read(res);
        await res.body?.cancel();
        if (res.status === 404) return undefined;
        throw Object.assign(new SourceUnavailable(`${this.name} answered ${res.status}`), { retry: res.status === 429 || res.status >= 500 });
      } catch (err) {
        if (wait === undefined || signal?.aborted || (err as { retry?: boolean }).retry === false) throw err;
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
    }
  }

  async #fetch(path: string, signal: AbortSignal | undefined, init: RequestInit = {}): Promise<Response> {
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    try {
      // The address comes from the operator's configuration; a redirect could point somewhere else.
      return await fetch(`${this.#base}${path}`, { ...init, redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    } catch {
      throw new SourceUnavailable(`${this.name} could not be reached`);
    }
  }

  async #read(res: Response): Promise<string> {
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for await (const chunk of res.body ?? []) {
        size += chunk.length;
        if (size > MAX_RESPONSE_BYTES) break;
        chunks.push(chunk);
      }
    } catch {
      throw new SourceUnavailable(`${this.name} stopped answering`);
    }
    if (size > MAX_RESPONSE_BYTES) throw this.#nonsense('answer (too large)');
    return Buffer.concat(chunks).toString('utf8');
  }

  #nonsense(what: string): SourceUnavailable {
    return new SourceUnavailable(`${this.name} gave an unusable ${what}`);
  }
}
