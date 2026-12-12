import { hex } from '@scure/base';
import { AppError } from '../errors.js';
import type { DerivedAddress, WatchOnlyWallet } from './descriptor.js';
import type { BitcoinNetwork } from './network.js';
import { type AddressCoin, BroadcastRefused, type ChainSource, type SourceTransaction } from './source.js';
import { type Coin, isCoinbase, type ProvenCoin, proves, transactionId } from './unsigned-payment.js';

/** How many unused addresses in a row mean that the end of a wallet was reached (BIP 44). */
const GAP = 20;
export const MAX_ADDRESSES = 1_000;
const PARALLEL = 6;
/** Wait for about this many blocks; an hour on average. */
const FEE_TARGET = 6;
const MIN_FEE_RATE = 1;
const COINBASE_MATURITY = 100;
const REST_AFTER_FAILURE_MS = 60_000;

export interface AgreedStatus {
  /** `absent` only when every source says so; `confirmed` only when every source names the same block. */
  readonly state: 'absent' | 'pending' | 'confirmed';
  readonly confirmations: number;
  readonly blockHeight: number | null;
}
export interface WalletScan {
  readonly confirmed: bigint;
  readonly pending: bigint;
  readonly nextReceive: number;
  readonly nextChange: number;
  readonly coins: readonly (Coin & { readonly height: number | null })[];
  readonly height: number;
}

/**
 * One Bitcoin network, read through one or more independent sources. Anything
 * that decides about money needs all of them to agree.
 */
export class BitcoinChain {
  readonly network: BitcoinNetwork;
  /** The first is asked for a wallet's addresses, so it should be the one that is nearest or your own. */
  readonly #sources: readonly [ChainSource, ...ChainSource[]];
  readonly #failedAt = new Map<ChainSource, number>();

  constructor(network: BitcoinNetwork, sources: readonly [ChainSource, ...ChainSource[]]) {
    this.network = network;
    this.#sources = sources;
  }

  get sourceNames(): string[] {
    return this.#sources.map((s) => s.name);
  }

  /** What each source sees right now, including the ones that do not answer. */
  async overview(signal?: AbortSignal) {
    const sources = await Promise.all(
      this.#sources.map(async (s) => {
        const [tip, fees] = await Promise.allSettled([s.tip(signal), s.feeRates(signal)]);
        return { name: s.name, tip: tip.status === 'fulfilled' ? tip.value : null, feeRate: fees.status === 'fulfilled' ? rateFor(fees.value) : null };
      }),
    );
    const heights = sources.flatMap((s) => (s.tip ? [s.tip.height] : []));
    // Sources a block apart are normal; further apart, one of them is stuck or wrong.
    const agree = heights.length === sources.length && Math.max(...heights) - Math.min(...heights) <= 1;
    const rates = sources.flatMap((s) => (s.feeRate === null ? [] : [s.feeRate]));
    return { sources, agree, feeRate: rates.length ? sensibleRate(rates) : null };
  }

  /**
   * Satoshis per 1000 virtual bytes. The lowest estimate wins: a fee that is
   * too low only means waiting, while one that is too high is money lost.
   */
  async feeRate(signal?: AbortSignal): Promise<bigint> {
    const answers = await Promise.allSettled(this.#sources.map(async (s) => rateFor(await s.feeRates(signal))));
    const rates = answers.flatMap((a) => (a.status === 'fulfilled' && a.value !== null ? [a.value] : []));
    if (!rates.length) throw unreachable();
    return BigInt(Math.ceil(sensibleRate(rates) * 1000));
  }

  async status(txid: string, signal?: AbortSignal): Promise<AgreedStatus> {
    const seen = await this.#all((s) => s.transaction(txid, signal));
    if (seen.every((t) => t === null)) return { state: 'absent', confirmations: 0, blockHeight: null };
    const block = seen[0]?.placement;
    if (!block?.confirmed || block.height === null || !seen.every((t) => t?.placement.confirmed && t.placement.blockHash === block.blockHash)) {
      return { state: 'pending', confirmations: 0, blockHeight: null };
    }
    const tips = await this.#all((s) => s.tip(signal));
    const confirmations = Math.min(...tips.map((t) => t.height)) - block.height + 1;
    return { state: 'confirmed', confirmations: Math.max(confirmations, 1), blockHeight: block.height };
  }

  /** The transaction every source agrees has spent this coin. */
  async spender(txid: string, vout: number, signal?: AbortSignal): Promise<string | null> {
    const found = await this.#all((s) => s.spender(txid, vout, signal));
    const first = found[0]?.txid;
    return first && found.every((f) => f?.txid === first) ? first : null;
  }

  /**
   * A transaction with its amounts. Those end up in the ledger when a payment
   * was replaced, so they are given only when every source tells the same story.
   */
  async lookUp(txid: string, signal?: AbortSignal): Promise<{ status: AgreedStatus; transaction: SourceTransaction | null }> {
    const status = await this.status(txid, signal);
    if (status.state === 'absent') return { status, transaction: null };
    const seen = await this.#all((s) => s.transaction(txid, signal));
    const story = (t: SourceTransaction | null) => t && [t.fee, ...t.outputs.map((o) => `${o.script}:${o.value}`)].join();
    const first = seen[0] ?? null;
    return { status, transaction: seen.every((t) => story(t) === story(first)) ? first : null };
  }

  /** Walk both address chains of a wallet and find what it holds. */
  async scan(wallet: WatchOnlyWallet, signal?: AbortSignal): Promise<WalletScan> {
    const tip = await this.#any((s) => s.tip(signal));
    const held: DerivedAddress[] = [];
    let [confirmed, pending] = [0n, 0n];
    const next: [number, number] = [0, 0];
    for (const chain of [0, 1] as const) {
      for (let start = 0; start < next[chain] + GAP; ) {
        const end = next[chain] + GAP;
        if (end > MAX_ADDRESSES) throw new AppError(422, 'WALLET_TOO_LARGE', `SOLVEN can follow wallets with up to ${MAX_ADDRESSES} used addresses.`);
        const batch = range(start, end).map((i) => wallet.derive(chain, i));
        const activity = await eachOf(batch, (a) => this.#any((s) => s.activity(a.address, signal)));
        for (const [i, a] of activity.entries()) {
          const address = batch[i] as DerivedAddress;
          if (!a.used) continue;
          next[chain] = address.index + 1;
          confirmed += a.confirmed;
          pending += a.pending;
          if (a.confirmed > 0n || a.pending > 0n) held.push(address);
        }
        start = end;
      }
    }
    const coins = (await eachOf(held, async (from) => (await this.#any((s) => s.coins(from.address, signal))).map((c) => toCoin(c, from)))).flat();
    return { confirmed, pending, nextReceive: next[0], nextChange: next[1], coins, height: tip.height };
  }

  /**
   * Fetch the whole transaction behind each coin and check its id, so that a
   * source cannot lie about what a coin is worth. Newly mined coins that the
   * network does not let anyone spend yet are left out.
   */
  async prove(coins: readonly (Coin & { readonly height: number | null })[], tip: number, signal?: AbortSignal): Promise<ProvenCoin[]> {
    const proven = await eachOf(coins, async (c) => {
      const raw = await this.#any((s) => s.rawTransaction(c.txid, signal));
      if (!raw) throw unreachable();
      const coin = { txid: c.txid, vout: c.vout, value: c.value, from: c.from, previous: hex.decode(raw) };
      if (!proves(coin)) {
        throw new AppError(502, 'BITCOIN_SOURCE_WRONG', 'A Bitcoin data source gave false information about a coin. Nothing was prepared.', {
          type: 'bitcoin.source_wrong',
          severity: 'critical',
          detail: { txid: c.txid, vout: c.vout },
        });
      }
      const immature = tip - (c.height ?? tip) + 1 < COINBASE_MATURITY && isCoinbase(coin.previous);
      return immature ? [] : [coin];
    });
    return proven.flat();
  }

  /**
   * Hand a signed transaction to the network. `sent` is true only when a source
   * accepted it or already shows it. Doing this twice is harmless: it is the
   * same transaction, and can only ever happen once.
   */
  async broadcast(rawHex: string, signal?: AbortSignal): Promise<{ sent: boolean; refusal: string | null }> {
    let refusal: string | null = null;
    let sent = false;
    for (const s of this.#sources) {
      try {
        await s.broadcast(rawHex, signal);
        sent = true;
      } catch (err) {
        if (err instanceof BroadcastRefused) refusal ??= err.message;
      }
    }
    if (!sent) {
      const txid = transactionId(hex.decode(rawHex));
      const seen = await Promise.allSettled(this.#sources.map((s) => s.transaction(txid, signal)));
      sent = seen.some((r) => r.status === 'fulfilled' && r.value !== null);
    }
    return { sent, refusal: sent ? null : refusal };
  }

  /** Every source must answer. One that does not leaves the matter open. */
  async #all<T>(ask: (s: ChainSource) => Promise<T>): Promise<T[]> {
    return Promise.all(this.#sources.map(ask)).catch(() => {
      throw unreachable();
    });
  }

  /** The first source that answers. One that failed a moment ago is asked last. */
  async #any<T>(ask: (s: ChainSource) => Promise<T>): Promise<T> {
    const since = Date.now() - REST_AFTER_FAILURE_MS;
    const resting = (s: ChainSource) => ((this.#failedAt.get(s) ?? 0) > since ? 1 : 0);
    for (const s of [...this.#sources].sort((x, y) => resting(x) - resting(y))) {
      try {
        return await ask(s);
      } catch {
        this.#failedAt.set(s, Date.now());
      }
    }
    throw unreachable();
  }
}

export const unreachable = () =>
  new AppError(503, 'BITCOIN_UNAVAILABLE', 'The Bitcoin network could not be read reliably just now. Nothing was changed. Please try again in a minute.');

/** The estimate for waiting about an hour, or the nearest shorter wait that is offered. */
function rateFor(rates: ReadonlyMap<number, number>): number | null {
  const offered = [...rates.keys()].filter((blocks) => blocks <= FEE_TARGET).sort((a, b) => b - a);
  const fallback = [...rates.keys()].sort((a, b) => a - b);
  return rates.get(offered[0] ?? fallback[0] ?? -1) ?? null;
}
const sensibleRate = (rates: readonly number[]) => Math.max(MIN_FEE_RATE, Math.min(...rates));

const toCoin = (c: AddressCoin, from: DerivedAddress) => ({ txid: c.txid, vout: c.vout, value: c.value, from, height: c.placement.confirmed ? c.placement.height : null });
const range = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i);

/** Run `fn` over every item, a few at a time, keeping their order. */
async function eachOf<A, B>(items: readonly A[], fn: (item: A) => Promise<B>): Promise<B[]> {
  const results: B[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i] as A);
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, items.length) }, worker));
  return results;
}
