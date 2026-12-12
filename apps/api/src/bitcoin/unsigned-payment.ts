import { secp256k1 } from '@noble/curves/secp256k1.js';
import { base64, hex } from '@scure/base';
import { OutScript, SigHash, Transaction } from '@scure/btc-signer';
import { equalBytes, hash160, sha256x2 } from '@scure/btc-signer/utils.js';
import { AppError } from '../errors.js';
import type { DerivedAddress } from './descriptor.js';

/** Below this, an output can cost more to spend than it is worth, and nodes refuse to pass it on. */
export const DUST_LIMIT = 546n;
const MAX_INPUTS = 50;
/** Lets the owner raise the fee later in their own wallet if the payment gets stuck (BIP 125). */
const REPLACEABLE = 0xfffffffd;
const READ_ANY = { allowUnknownInputs: true, allowUnknownOutputs: true, allowUnknownVersion: true, disableScriptCheck: true } as const;

/** A coin in the owner's wallet, with the complete transaction that created it. */
export interface Coin {
  readonly txid: string;
  readonly vout: number;
  readonly value: bigint;
  readonly from: DerivedAddress;
}
export interface ProvenCoin extends Coin {
  readonly previous: Uint8Array;
}

export interface PaymentRequest {
  readonly script: Uint8Array;
  readonly amount: bigint;
  readonly feeLimit: bigint;
  /** Satoshis per 1000 virtual bytes. */
  readonly feeRate: bigint;
  readonly change: DerivedAddress;
}
export interface Selection<C extends Coin = Coin> {
  readonly coins: readonly C[];
  readonly fee: bigint;
  /** Zero when what is left over is too small to send back, and goes to the fee. */
  readonly change: bigint;
}
export interface UnsignedPayment extends Selection {
  readonly psbt: string;
  /** Fixed before signing, because SegWit signatures are not part of it. */
  readonly txid: string;
  readonly virtualSize: number;
}

export const transactionId = (raw: Uint8Array): string => Transaction.fromRaw(raw, READ_ANY).id;
/** Whether this transaction created new coins, as the first one of each block does. */
export const isCoinbase = (raw: Uint8Array): boolean =>
  Transaction.fromRaw(raw, READ_ANY)
    .getInput(0)
    .txid?.every((b) => b === 0) ?? false;
const idOfUnsigned = (tx: Transaction): string => hex.encode(sha256x2(tx.unsignedTx).reverse());

/** Upper bound on the size once signed: every input P2WPKH with the longest usual signature. */
export function virtualSize(inputs: number, outputScripts: readonly number[]): number {
  const outputs = outputScripts.reduce((sum, length) => sum + 8 + 1 + length, 0);
  const base = 4 + 4 + (inputs < 253 ? 1 : 3) + 1 + inputs * 41 + outputs;
  return Math.ceil((base * 4 + 2 + inputs * 108) / 4);
}
const feeFor = (size: number, rate: bigint) => (BigInt(size) * rate + 999n) / 1000n;

/** Choose coins, largest first, until they cover the amount and the fee. The same coins always give the same choice. */
export function selectCoins<C extends Coin>(available: readonly C[], r: PaymentRequest): Selection<C> {
  if (r.amount < DUST_LIMIT) throw new AppError(422, 'AMOUNT_TOO_SMALL', `The Bitcoin network does not carry payments below ${DUST_LIMIT} satoshis.`);
  const sorted = [...available].sort((a, b) => (a.value === b.value ? (`${a.txid}:${a.vout}` < `${b.txid}:${b.vout}` ? -1 : 1) : a.value > b.value ? -1 : 1));
  const total = sorted.reduce((sum, c) => sum + c.value, 0n);
  const coins: C[] = [];
  let sum = 0n;
  let cheapest: bigint | undefined;
  for (const coin of sorted.slice(0, MAX_INPUTS)) {
    coins.push(coin);
    sum += coin.value;
    if (sum < r.amount + feeFor(virtualSize(coins.length, [r.script.length]), r.feeRate)) continue;
    const withChange = feeFor(virtualSize(coins.length, [r.script.length, r.change.script.length]), r.feeRate);
    const left = sum - r.amount - withChange;
    const choice = left >= DUST_LIMIT ? { coins, fee: withChange, change: left } : { coins, fee: sum - r.amount, change: 0n };
    if (choice.fee <= r.feeLimit) return choice;
    if (cheapest === undefined || choice.fee < cheapest) cheapest = choice.fee;
  }
  if (cheapest === undefined) {
    const reason = total >= r.amount ? 'the fee on top of it' : 'this payment';
    throw new AppError(409, 'NOT_ENOUGH_COINS', `The wallet's confirmed, unused coins do not cover ${reason}. Nothing was prepared.`);
  }
  throw new AppError(
    409,
    'FEE_ABOVE_LIMIT',
    `This would now cost at least ${cheapest} satoshis in network fees, above the approved limit of ${r.feeLimit}. Wait, or cancel and propose it with a higher limit.`,
  );
}

/**
 * Build the payment for the owner's wallet to sign. Each coin comes with the
 * whole transaction that created it, so neither SOLVEN nor the wallet has to
 * believe anyone's word about what the coin is worth.
 */
export function buildUnsigned(selection: Selection<ProvenCoin>, r: PaymentRequest, fingerprint: number): UnsignedPayment {
  const tx = new Transaction();
  for (const c of selection.coins) {
    if (!proves(c)) throw new Error('A coin does not match the transaction that is said to have created it.');
    tx.addInput({
      txid: c.txid,
      index: c.vout,
      sequence: REPLACEABLE,
      nonWitnessUtxo: c.previous,
      witnessUtxo: { script: c.from.script, amount: c.value },
      bip32Derivation: [[c.from.publicKey, { fingerprint, path: c.from.path }]],
    });
  }
  tx.addOutput({ script: r.script, amount: r.amount });
  if (selection.change > 0n) {
    tx.addOutput({ script: r.change.script, amount: selection.change, bip32Derivation: [[r.change.publicKey, { fingerprint, path: r.change.path }]] });
  }
  const built: UnsignedPayment = {
    ...selection,
    psbt: base64.encode(tx.toPSBT(0)),
    txid: idOfUnsigned(tx),
    virtualSize: virtualSize(selection.coins.length, selection.change > 0n ? [r.script.length, r.change.script.length] : [r.script.length]),
  };
  assertAsApproved(built, r);
  return built;
}

/** Whether the full previous transaction really has this id and really pays this much to this address. */
export function proves(c: ProvenCoin): boolean {
  try {
    const tx = Transaction.fromRaw(c.previous, READ_ANY);
    if (tx.id !== c.txid || c.vout >= tx.outputsLength) return false;
    const output = tx.getOutput(c.vout);
    return output.amount === c.value && output.script !== undefined && equalBytes(output.script, c.from.script);
  } catch {
    return false;
  }
}

/** Read the finished payment back from its own bytes and compare it with what was approved. */
export function assertAsApproved(p: UnsignedPayment, r: PaymentRequest): void {
  const tx = Transaction.fromPSBT(base64.decode(p.psbt));
  const outputs = Array.from({ length: tx.outputsLength }, (_, i) => tx.getOutput(i));
  const spent = Array.from({ length: tx.inputsLength }, (_, i) => tx.getInput(i));
  const [pay, change, ...others] = outputs;
  const inputsMatch = spent.length === p.coins.length && spent.every((s, i) => s.txid !== undefined && hex.encode(s.txid) === p.coins[i]?.txid && s.index === p.coins[i]?.vout);
  const paid = outputs.reduce((sum, o) => sum + (o.amount ?? 0n), 0n);
  const worth = p.coins.reduce((sum, c) => sum + c.value, 0n);
  const right =
    inputsMatch &&
    others.length === 0 &&
    pay?.script !== undefined &&
    equalBytes(pay.script, r.script) &&
    pay.amount === r.amount &&
    (change === undefined ? p.change === 0n : change.script !== undefined && equalBytes(change.script, r.change.script) && change.amount === p.change) &&
    worth - paid === p.fee &&
    p.fee > 0n &&
    p.fee <= r.feeLimit &&
    idOfUnsigned(tx) === p.txid;
  if (!right) throw new Error('The prepared Bitcoin payment does not match what was approved.');
}

const notThisPayment = () =>
  new AppError(422, 'SIGNED_PAYMENT_DIFFERENT', 'This is not the payment SOLVEN prepared. It has been changed, or it belongs to another payment. Nothing was sent.');
const notSigned = () => new AppError(422, 'NOT_FULLY_SIGNED', 'This payment is not signed, or a signature in it is wrong. Sign it in your wallet first. Nothing was sent.');

/**
 * Accept a signed payment only if it is exactly the one that was prepared and
 * every signature in it is right. Takes a signed PSBT in base64, or the final
 * transaction in hex. Returns the transaction in hex, ready for the network.
 */
export function verifySigned(prepared: { readonly psbt: string; readonly txid: string }, submitted: string): string {
  const text = submitted.replace(/\s+/g, '');
  const original = Transaction.fromPSBT(base64.decode(prepared.psbt));
  let raw: Uint8Array;
  if (/^(?:[0-9a-fA-F]{2})+$/.test(text) && !text.toLowerCase().startsWith('70736274ff')) {
    raw = hex.decode(text.toLowerCase());
  } else {
    let tx: Transaction;
    try {
      tx = Transaction.fromPSBT(/^70736274ff/i.test(text) ? hex.decode(text.toLowerCase()) : base64.decode(text));
    } catch {
      throw new AppError(422, 'UNREADABLE_PAYMENT', 'This is not a signed Bitcoin payment. Export the signed PSBT from your wallet and try again.');
    }
    if (idOfUnsigned(tx) !== prepared.txid) throw notThisPayment();
    try {
      if (!tx.isFinal) tx.finalize();
      raw = tx.extract();
    } catch {
      throw notSigned();
    }
  }
  let final: Transaction;
  try {
    final = Transaction.fromRaw(raw, READ_ANY);
  } catch {
    throw new AppError(422, 'UNREADABLE_PAYMENT', 'This is not a signed Bitcoin payment. Export the signed PSBT from your wallet and try again.');
  }
  if (final.id !== prepared.txid) throw notThisPayment();
  for (let i = 0; i < original.inputsLength; i++) {
    const coin = original.getInput(i).witnessUtxo;
    const witness = final.getInput(i).finalScriptWitness ?? [];
    if (!coin || !signedRightly(final, i, coin.script, coin.amount, witness)) throw notSigned();
  }
  return hex.encode(raw);
}

/** A P2WPKH input: one signature over the whole transaction (SIGHASH_ALL), by the key the coin belongs to. */
function signedRightly(tx: Transaction, index: number, script: Uint8Array, amount: bigint, witness: readonly Uint8Array[]): boolean {
  const [signature, publicKey] = witness;
  if (witness.length !== 2 || !signature || !publicKey || signature[signature.length - 1] !== SigHash.ALL) return false;
  const owner = OutScript.decode(script);
  if (owner.type !== 'wpkh' || !equalBytes(hash160(publicKey), owner.hash)) return false;
  try {
    const message = tx.preimageWitnessV0(index, OutScript.encode({ type: 'pkh', hash: owner.hash }), SigHash.ALL, amount);
    return secp256k1.verify(signature.subarray(0, -1), message, publicKey, { prehash: false, format: 'der', lowS: true });
  } catch {
    return false;
  }
}
