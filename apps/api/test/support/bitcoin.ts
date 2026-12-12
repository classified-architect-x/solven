import { createHash, randomBytes } from 'node:crypto';
import { base64, hex } from '@scure/base';
import { HDKey } from '@scure/bip32';
import { Address, OutScript, p2wpkh, Transaction } from '@scure/btc-signer';
import { pubECDSA } from '@scure/btc-signer/utils.js';
import { descriptorChecksum } from '../../src/bitcoin/descriptor.js';
import { BITCOIN_NETWORKS, type BitcoinNetwork } from '../../src/bitcoin/network.js';
import { BroadcastRefused, type ChainSource, type Placement, SourceUnavailable } from '../../src/bitcoin/source.js';

const ANY = { allowUnknownInputs: true, allowUnknownOutputs: true, disableScriptCheck: true } as const;
const scriptHex = (s: Uint8Array | undefined) => hex.encode(s ?? new Uint8Array());

interface Entry {
  readonly raw: Uint8Array;
  readonly tx: Transaction;
  readonly fee: bigint;
  height: number | null;
}

/**
 * A Bitcoin network in memory. It holds real, serialised and signed
 * transactions, refuses to spend a coin twice, and lets a waiting transaction
 * be replaced, as the real one does.
 */
export class FakeBitcoin {
  readonly network: BitcoinNetwork;
  readonly entries = new Map<string, Entry>();
  height = 1_000;

  constructor(network: BitcoinNetwork = BITCOIN_NETWORKS.signet) {
    this.network = network;
  }

  blockHash = (height: number) => createHash('sha256').update(`block ${this.network.id} ${height}`).digest('hex');

  /** Someone else pays `value` to an address. Unconfirmed until mined. */
  fund(address: string, value: bigint): string {
    const key = randomBytes(32);
    const from = p2wpkh(pubECDSA(key), this.network.addresses);
    const tx = new Transaction();
    tx.addInput({ txid: randomBytes(32), index: 0, witnessUtxo: { script: from.script, amount: value + 1_000n } });
    tx.addOutputAddress(address, value, this.network.addresses);
    tx.sign(key);
    tx.finalize();
    this.entries.set(tx.id, { raw: tx.extract(), tx: Transaction.fromRaw(tx.extract(), ANY), fee: 1_000n, height: null });
    return tx.id;
  }

  mine(blocks = 1): void {
    for (const e of this.entries.values()) e.height ??= this.height + 1;
    this.height += blocks;
  }

  accept(rawHex: string): string {
    const raw = hex.decode(rawHex);
    const tx = Transaction.fromRaw(raw, ANY);
    if (this.entries.has(tx.id)) throw new BroadcastRefused('Transaction already known');
    let value = 0n;
    const replaced: string[] = [];
    for (let i = 0; i < tx.inputsLength; i++) {
      const input = tx.getInput(i);
      const previous = this.entries.get(scriptHex(input.txid));
      if (!previous || input.finalScriptWitness?.length !== 2) throw new BroadcastRefused('bad-txns-inputs-missingorspent');
      const other = this.spenderOf(scriptHex(input.txid), input.index as number);
      if (other && this.entries.get(other)?.height !== null) throw new BroadcastRefused('bad-txns-inputs-missingorspent');
      if (other) replaced.push(other);
      value += previous.tx.getOutput(input.index as number).amount ?? 0n;
    }
    let paid = 0n;
    for (let i = 0; i < tx.outputsLength; i++) paid += tx.getOutput(i).amount ?? 0n;
    if (paid >= value) throw new BroadcastRefused('bad-txns-in-belowout');
    for (const id of replaced) this.entries.delete(id);
    this.entries.set(tx.id, { raw, tx, fee: value - paid, height: null });
    return tx.id;
  }

  spenderOf(txid: string, vout: number): string | null {
    for (const [id, e] of this.entries) {
      for (let i = 0; i < e.tx.inputsLength; i++) {
        const input = e.tx.getInput(i);
        if (scriptHex(input.txid) === txid && input.index === vout) return id;
      }
    }
    return null;
  }

  outputsTo(script: string): { txid: string; vout: number; value: bigint; height: number | null }[] {
    return [...this.entries].flatMap(([txid, e]) =>
      Array.from({ length: e.tx.outputsLength }, (_, vout) => ({ vout, out: e.tx.getOutput(vout) }))
        .filter(({ out }) => scriptHex(out.script) === script)
        .map(({ vout, out }) => ({ txid, vout, value: out.amount as bigint, height: e.height })),
    );
  }
}

/** One service's view of the network. It can be silent, behind, slow with news, or dishonest. */
export class FakeSource implements ChainSource {
  down = false;
  /** Accepts a transaction but loses the answer. */
  losesAnswers = false;
  /** Blocks it has not heard of yet. */
  behind = 0;
  feeRate = 1;
  /** Multiplies what it says coins are worth. */
  exaggerates = 1n;
  calls = 0;
  broadcasts = 0;

  constructor(
    readonly name: string,
    readonly chain: FakeBitcoin,
  ) {}

  #ask(): void {
    this.calls++;
    if (this.down) throw new SourceUnavailable(`${this.name} is down`);
  }
  #placement(height: number | null): Placement {
    return height !== null && height <= this.chain.height - this.behind
      ? { confirmed: true, height, blockHash: this.chain.blockHash(height) }
      : { confirmed: false, height: null, blockHash: null };
  }

  async tip() {
    this.#ask();
    const height = this.chain.height - this.behind;
    return { height, hash: this.chain.blockHash(height), time: 1_797_000_000 };
  }
  async feeRates() {
    this.#ask();
    return new Map([
      [1, this.feeRate * 2],
      [6, this.feeRate],
      [144, this.feeRate / 2],
    ]);
  }
  async transaction(txid: string) {
    this.#ask();
    const e = this.chain.entries.get(txid);
    if (!e) return null;
    return {
      txid,
      fee: e.fee,
      placement: this.#placement(e.height),
      inputs: Array.from({ length: e.tx.inputsLength }, (_, i) => ({ txid: scriptHex(e.tx.getInput(i).txid), vout: e.tx.getInput(i).index as number })),
      outputs: Array.from({ length: e.tx.outputsLength }, (_, i) => {
        const out = e.tx.getOutput(i);
        const script = out.script as Uint8Array;
        return { script: scriptHex(script), value: out.amount as bigint, address: Address(this.chain.network.addresses).encode(OutScript.decode(script)) };
      }),
    };
  }
  async rawTransaction(txid: string) {
    this.#ask();
    const e = this.chain.entries.get(txid);
    return e ? hex.encode(e.raw) : null;
  }
  async spender(txid: string, vout: number) {
    this.#ask();
    const id = this.chain.spenderOf(txid, vout);
    return id ? { txid: id, placement: this.#placement(this.chain.entries.get(id)?.height ?? null) } : null;
  }
  #held(address: string) {
    const script = hex.encode(OutScript.encode(Address(this.chain.network.addresses).decode(address)));
    return this.chain.outputsTo(script).map((o) => ({ ...o, spent: this.chain.spenderOf(o.txid, o.vout) }));
  }
  async activity(address: string) {
    this.#ask();
    let [confirmed, pending] = [0n, 0n];
    const all = this.#held(address);
    for (const o of all) {
      if (this.#placement(o.height).confirmed) confirmed += o.value;
      else pending += o.value;
      if (!o.spent) continue;
      if (this.#placement(this.chain.entries.get(o.spent)?.height ?? null).confirmed) confirmed -= o.value;
      else pending -= o.value;
    }
    return { used: all.length > 0, confirmed, pending };
  }
  async coins(address: string) {
    this.#ask();
    return this.#held(address)
      .filter((o) => !o.spent)
      .map((o) => ({ txid: o.txid, vout: o.vout, value: o.value * this.exaggerates, placement: this.#placement(o.height) }));
  }
  async broadcast(rawHex: string) {
    this.#ask();
    this.broadcasts++;
    this.chain.accept(rawHex);
    if (this.losesAnswers) throw new SourceUnavailable('connection lost');
  }
}

/** The owner's own wallet, which holds the keys. SOLVEN only ever sees its descriptor. */
export class OwnersWallet {
  readonly #master: HDKey;
  readonly #account: HDKey;
  readonly network: BitcoinNetwork;

  constructor(network: BitcoinNetwork = BITCOIN_NETWORKS.signet, seed: Uint8Array = randomBytes(32)) {
    this.network = network;
    this.#master = HDKey.fromMasterSeed(seed, network.keyVersions);
    this.#account = this.#master.derive(`m/84'/${network.coinType}'/0'`);
  }

  describe(key: string, origin = `${this.fingerprint}/84h/${this.network.coinType}h/0h`, tail = '/<0;1>/*'): string {
    const body = `wpkh([${origin}]${key}${tail})`;
    return `${body}#${descriptorChecksum(body)}`;
  }
  get fingerprint(): string {
    return this.#master.fingerprint.toString(16).padStart(8, '0');
  }
  get publicKey(): string {
    return this.#account.publicExtendedKey;
  }
  get privateKey(): string {
    return this.#account.privateExtendedKey;
  }
  get descriptor(): string {
    return this.describe(this.publicKey);
  }
  address(chain: 0 | 1, index: number): string {
    return p2wpkh(this.#account.deriveChild(chain).deriveChild(index).publicKey as Uint8Array, this.network.addresses).address as string;
  }

  /** Sign the way a wallet does: find its own keys through the paths in the PSBT. */
  sign(psbt: string, change?: (tx: Transaction) => void, allow?: number[]): Transaction {
    const tx = Transaction.fromPSBT(base64.decode(psbt));
    change?.(tx);
    tx.sign(this.#master as unknown as Parameters<Transaction['sign']>[0], allow);
    return tx;
  }
  signed = (psbt: string): string => base64.encode(this.sign(psbt).toPSBT());

  /** Spend the same coins differently, as when raising a fee or paying someone else. */
  respend(psbt: string, outputs: { address: string; amount: bigint }[]): string {
    const prepared = Transaction.fromPSBT(base64.decode(psbt));
    const tx = new Transaction();
    for (let i = 0; i < prepared.inputsLength; i++) {
      const { txid, index, witnessUtxo, bip32Derivation, sequence } = prepared.getInput(i);
      tx.addInput({ txid, index, witnessUtxo, bip32Derivation, sequence } as Parameters<Transaction['addInput']>[0]);
    }
    for (const o of outputs) tx.addOutputAddress(o.address, o.amount, this.network.addresses);
    tx.sign(this.#master as unknown as Parameters<Transaction['sign']>[0]);
    tx.finalize();
    return tx.hex;
  }
}

/** Any valid address that belongs to nobody in the test. */
export const strangersAddress = (network: BitcoinNetwork = BITCOIN_NETWORKS.signet): string => p2wpkh(pubECDSA(randomBytes(32)), network.addresses).address as string;
