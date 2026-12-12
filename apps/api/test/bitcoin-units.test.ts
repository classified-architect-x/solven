import { pbkdf2Sync, randomBytes } from 'node:crypto';
import { base64, hex } from '@scure/base';
import { OutScript, p2pkh, p2sh, p2tr, p2wpkh, p2wsh, SigHash, Transaction } from '@scure/btc-signer';
import { pubECDSA, pubSchnorr, signECDSA } from '@scure/btc-signer/utils.js';
import { describe, expect, it } from 'vitest';
import { descriptorChecksum, looksSecret, parseDescriptor } from '../src/bitcoin/descriptor.js';
import { BITCOIN_NETWORKS, parseAddress } from '../src/bitcoin/network.js';
import {
  assertAsApproved,
  buildUnsigned,
  type Coin,
  DUST_LIMIT,
  type PaymentRequest,
  type ProvenCoin,
  proves,
  selectCoins,
  verifySigned,
  virtualSize,
} from '../src/bitcoin/unsigned-payment.js';
import { FakeBitcoin, OwnersWallet, strangersAddress } from './support/bitcoin.js';

const { mainnet, signet } = BITCOIN_NETWORKS;
const codeOf = (fn: () => unknown): string | undefined => {
  try {
    fn();
    return undefined;
  } catch (err) {
    return (err as { code?: string }).code ?? (err as Error).message;
  }
};

describe('wallet descriptors', () => {
  it('computes the checksum of the BIP 380 test vector', () => {
    expect(descriptorChecksum('raw(deadbeef)')).toBe('89f8spxm');
    expect(descriptorChecksum('raw(deedbeef)')).not.toBe('89f8spxm');
    expect(descriptorChecksum('raw(Ü)')).toBeUndefined();
  });

  it('derives the addresses of the BIP 84 test vector', () => {
    const words = `${'abandon '.repeat(11)}about`;
    const owner = new OwnersWallet(mainnet, pbkdf2Sync(words, 'mnemonic', 2048, 64, 'sha512'));
    const w = parseDescriptor(mainnet, owner.descriptor);
    expect(w.derive(0, 0).address).toBe('bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu');
    expect(w.derive(0, 1).address).toBe('bc1qnjg0jd8228aq7egyzacy8cys3knf9xvrerkf9g');
    expect(w.derive(1, 0).address).toBe('bc1q8c6fshw2dlwun7ekn9qwf37cu2rn755upcp6el');
    expect(hex.encode(w.derive(0, 0).publicKey)).toBe('0330d54fd0dd420a6e5f8d3624f5f3482cae350f79d5f0753bf5beef9c2d91af3c');
  });

  const owner = new OwnersWallet();
  it('accepts the ways wallets write the same thing, and keeps one form', () => {
    const body = (d: string) => d.split('#')[0] as string;
    const tick = body(owner.descriptor).replaceAll('h/', "'/").replace('h]', "']");
    const single = owner.describe(owner.publicKey, undefined, '/0/*');
    for (const text of [owner.descriptor, `  ${owner.descriptor}\n`, `${tick}#${descriptorChecksum(tick)}`, single]) {
      expect(parseDescriptor(signet, text).descriptor).toBe(owner.descriptor);
    }
  });

  const other = new OwnersWallet(mainnet);
  const swapped = owner.descriptor.replace(/\/84h\/1h/, '/84h/0h');
  it.each([
    ['no checksum', owner.descriptor.split('#')[0]],
    ['a changed character', owner.descriptor.replace('wpkh([', 'wpkh([0').replace(/.(?=\/84h)/, '')],
    ['a checksum that is too short', owner.descriptor.slice(0, -1)],
    ['two checksums', `${owner.descriptor}#${owner.descriptor.slice(-8)}`],
    ['a wallet for real bitcoin', other.descriptor],
    ['a path for another network', `${swapped.split('#')[0]}#${descriptorChecksum(swapped.split('#')[0] as string)}`],
    ['another script type', `wsh(pk(${owner.publicKey}/0/*))#${descriptorChecksum(`wsh(pk(${owner.publicKey}/0/*))`)}`],
    ['no origin', `wpkh(${owner.publicKey}/<0;1>/*)#${descriptorChecksum(`wpkh(${owner.publicKey}/<0;1>/*)`)}`],
    ['a hardened tail', owner.describe(owner.publicKey, undefined, '/0h/*')],
    ['the account key of another depth', owner.describe(owner.publicKey, `${owner.fingerprint}/84h/1h/0h/0h`)],
  ])('refuses %s', (_what, text) => expect(codeOf(() => parseDescriptor(signet, text as string))).toBe('INVALID_DESCRIPTOR'));

  it('refuses private keys and backup words, and says they are exposed', () => {
    for (const text of [owner.describe(owner.privateKey), owner.privateKey, `${'abandon '.repeat(11)}about`, `  ${'zoo '.repeat(23)}vote `]) {
      expect(looksSecret(text)).toBe(true);
      expect(codeOf(() => parseDescriptor(signet, text))).toBe('PRIVATE_KEY_REFUSED');
    }
    // Single keys, from the official examples in BIP 380.
    for (const key of ['5KYZdUEo39z3FPrtuX2QbbwGnNP5zTd7yyr2SC1j299sBCnWjss', 'L4rK1yDtCWekvXuE6oXD9jCYfFNV2cWRpVuPLBcCU2z8TrisoyY1']) {
      for (const text of [key, `wpkh(${key})#00000000`]) expect(looksSecret(text)).toBe(true);
    }
  });

  it('never takes a public wallet for a private one, whatever letters happen to be in it', () => {
    expect(looksSecret(owner.descriptor)).toBe(false);
    const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
    const some = (n: number) => Array.from(randomBytes(n), (b) => alphabet[b % 58]).join('');
    const around = (middle: string) => `wpkh([73c5da0a/84h/1h/0h]tpub${some(40)}${middle}${some(67 - middle.length)}/<0;1>/*)#lxek0ef2`;
    for (const unlucky of ['xprv', 'tprv', 'aPRv', 'Zprv', 'KPrV']) expect(looksSecret(around(unlucky)), unlucky).toBe(false);
    let alarms = 0;
    for (let i = 0; i < 20_000; i++) if (looksSecret(around(''))) alarms++;
    expect(alarms).toBe(0);
  });
});

describe('addresses', () => {
  const key = randomBytes(32);
  const pub = pubECDSA(key);
  const all = (n: typeof mainnet) => [
    p2pkh(pub, n.addresses).address,
    p2sh(p2wpkh(pub, n.addresses), n.addresses).address,
    p2wpkh(pub, n.addresses).address,
    p2wsh(p2pkh(pub, n.addresses), n.addresses).address,
    p2tr(pubSchnorr(key), undefined, n.addresses).address,
  ];
  it('accepts every usual kind on its own network and none from the other', () => {
    for (const [own, foreign] of [
      [mainnet, signet],
      [signet, mainnet],
    ] as const) {
      for (const a of all(own) as string[]) {
        expect(parseAddress(own, ` ${a} `).address).toBe(a);
        expect(codeOf(() => parseAddress(foreign, a))).toBe('INVALID_ADDRESS');
      }
    }
  });
  it('reads capitals from a QR code, and refuses mixed case and any single wrong character', () => {
    const a = p2wpkh(pub, signet.addresses).address as string;
    expect(parseAddress(signet, a.toUpperCase()).address).toBe(a);
    expect(codeOf(() => parseAddress(signet, `TB1${a.slice(3)}`))).toBe('INVALID_ADDRESS');
    for (let i = 3; i < a.length; i++) {
      const wrong = `${a.slice(0, i)}${a[i] === 'q' ? 'p' : 'q'}${a.slice(i + 1)}`;
      expect(codeOf(() => parseAddress(signet, wrong))).toBe('INVALID_ADDRESS');
    }
    for (const junk of ['', 'tb1', 'hello', '62001111', 'tb1pfees9rn5nz']) expect(codeOf(() => parseAddress(signet, junk))).toBe('INVALID_ADDRESS');
  });
});

const owner = new OwnersWallet();
const wallet = parseDescriptor(signet, owner.descriptor);
/** Coins that really exist on a fake network, each on its own address. */
function coinsWorth(...values: bigint[]): ProvenCoin[] {
  const net = new FakeBitcoin();
  return values.map((value, i) => {
    const from = wallet.derive(0, i);
    const txid = net.fund(from.address, value);
    return { txid, vout: 0, value, from, previous: (net.entries.get(txid) as { raw: Uint8Array }).raw };
  });
}
const request = (over: Partial<PaymentRequest> = {}): PaymentRequest => ({
  script: parseAddress(signet, strangersAddress()).script,
  amount: 50_000n,
  feeLimit: 5_000n,
  feeRate: 1_000n,
  change: wallet.derive(1, 0),
  ...over,
});
const build = (coins: ProvenCoin[], r: PaymentRequest) => buildUnsigned(selectCoins(coins, r), r, wallet.fingerprint);

describe('choosing coins', () => {
  it('never pays too little, wastes money or exceeds the approved fee, over many random wallets', () => {
    const from = wallet.derive(0, 0);
    const rand = (n: number) => BigInt(Math.floor(Math.random() * n));
    let [made, refused] = [0, 0];
    const { script, change } = request();
    for (let round = 0; round < 3_000; round++) {
      const coins: Coin[] = Array.from({ length: 1 + Math.floor(Math.random() * 12) }, () => ({ txid: hex.encode(randomBytes(32)), vout: 0, value: 300n + rand(60_000), from }));
      const r = { script, change, amount: DUST_LIMIT + rand(150_000), feeRate: 1_000n + rand(20_000), feeLimit: rand(20_000) };
      try {
        const s = selectCoins(coins, r);
        made++;
        const sum = s.coins.reduce((t, c) => t + c.value, 0n);
        const size = virtualSize(s.coins.length, s.change ? [r.script.length, 22] : [r.script.length]);
        expect(sum).toBe(r.amount + s.fee + s.change);
        expect(s.fee <= r.feeLimit).toBe(true);
        expect(s.fee * 1000n >= BigInt(size) * r.feeRate).toBe(true);
        expect(s.change === 0n || s.change >= DUST_LIMIT).toBe(true);
        expect(new Set(s.coins.map((c) => c.txid)).size).toBe(s.coins.length);
      } catch (err) {
        refused++;
        expect(['NOT_ENOUGH_COINS', 'FEE_ABOVE_LIMIT']).toContain((err as { code?: string }).code);
      }
    }
    expect(Math.min(made, refused)).toBeGreaterThan(300);
  });
  it('explains what is wrong', () => {
    expect(codeOf(() => selectCoins(coinsWorth(100_000n), request({ amount: 545n })))).toBe('AMOUNT_TOO_SMALL');
    expect(codeOf(() => selectCoins(coinsWorth(50_050n), request()))).toBe('NOT_ENOUGH_COINS');
    expect(codeOf(() => selectCoins([], request()))).toBe('NOT_ENOUGH_COINS');
    expect(codeOf(() => selectCoins(coinsWorth(90_000n), request({ feeLimit: 100n })))).toBe('FEE_ABOVE_LIMIT');
  });
});

describe('unsigned payments', () => {
  it('carry the exact amount, return the change, and are no larger than estimated once signed', () => {
    for (const values of [[90_000n], [30_000n, 25_000n], [12_000n, 11_000n, 10_000n, 9_500n, 9_000n]]) {
      const r = request();
      const p = build(coinsWorth(...values), r);
      const signed = owner.sign(p.psbt);
      signed.finalize();
      expect(signed.id).toBe(p.txid);
      expect(signed.vsize).toBeLessThanOrEqual(p.virtualSize);
      expect(p.virtualSize - signed.vsize).toBeLessThanOrEqual(1 + p.coins.length);
      expect(signed.getOutput(0)).toMatchObject({ amount: 50_000n, script: r.script });
      expect(p.change + 50_000n + p.fee).toBe(p.coins.reduce((s, c) => s + c.value, 0n));
    }
  });
  it('hold everything a careful wallet checks, and no key', () => {
    const p = build(coinsWorth(90_000n), request());
    const tx = Transaction.fromPSBT(base64.decode(p.psbt));
    const input = tx.getInput(0);
    expect(input.nonWitnessUtxo).toBeDefined();
    expect(input.sequence).toBe(0xfffffffd);
    expect(input.bip32Derivation?.[0]?.[1]).toEqual({ fingerprint: wallet.fingerprint, path: [84 + 2 ** 31, 1 + 2 ** 31, 2 ** 31, 0, 0] });
    expect(tx.getOutput(1).bip32Derivation?.[0]?.[1].path.slice(3)).toEqual([1, 0]);
    expect(codeOf(() => verifySigned(p, p.psbt))).toBe('NOT_FULLY_SIGNED');
  });
  it('are read back and refused if anything differs from what was approved', () => {
    const r = request();
    const coins = coinsWorth(90_000n);
    const p = build(coins, r);
    expect(() => assertAsApproved(p, r)).not.toThrow();
    const other = wallet.derive(1, 9);
    for (const [payment, approved] of [
      [p, { ...r, amount: 49_999n }],
      [p, { ...r, script: other.script }],
      [p, { ...r, change: other }],
      [p, { ...r, feeLimit: p.fee - 1n }],
      [{ ...p, fee: p.fee + 1n }, r],
      [{ ...p, change: 0n }, r],
      [{ ...p, txid: coins[0]?.txid as string }, r],
      [{ ...p, coins: coinsWorth(90_000n) }, r],
    ] as const)
      expect(() => assertAsApproved(payment, approved)).toThrow(/does not match what was approved/);
  });
  it('refuse a coin whose story is false', () => {
    const [coin] = coinsWorth(90_000n) as [ProvenCoin];
    const [another] = coinsWorth(90_000n) as [ProvenCoin];
    expect(proves(coin)).toBe(true);
    for (const lie of [
      { ...coin, value: 90_001n },
      { ...coin, vout: 1 },
      { ...coin, txid: another.txid },
      { ...coin, from: wallet.derive(0, 1) },
      { ...coin, previous: another.previous },
      { ...coin, previous: new Uint8Array([1, 2, 3]) },
    ]) {
      expect(proves(lie)).toBe(false);
      expect(() => build([lie], request())).toThrow(/does not match the transaction/);
    }
  });
});

describe('signed payments', () => {
  const p = build(coinsWorth(30_000n, 25_000n), request({ amount: 50_000n }));
  const finished = owner.sign(p.psbt);
  finished.finalize();

  it('are accepted in each form a wallet exports', () => {
    const partly = owner.signed(p.psbt);
    const spaced = partly.replace(/(.{76})/g, '$1\r\n');
    for (const text of [partly, spaced, base64.encode(finished.toPSBT()), hex.encode(base64.decode(partly)), finished.hex, ` ${finished.hex.toUpperCase()}\n`]) {
      expect(verifySigned(p, text)).toBe(finished.hex);
    }
  });
  it('are refused when anything about them was changed', () => {
    const elsewhere = owner.respend(p.psbt, [{ address: strangersAddress(), amount: 50_000n }]);
    const less = owner.respend(p.psbt, [{ address: strangersAddress(), amount: 10_000n }]);
    const others = build(coinsWorth(90_000n), request());
    for (const text of [elsewhere, less, owner.signed(others.psbt)]) expect(codeOf(() => verifySigned(p, text))).toBe('SIGNED_PAYMENT_DIFFERENT');
  });
  it('are refused when a signature is missing, wrong, or covers only part of the payment', () => {
    const withWitness = (change: (w: Uint8Array[]) => Uint8Array[]) => {
      const tx = Transaction.fromRaw(finished.extract(), { allowUnknownInputs: true });
      tx.updateInput(0, { finalScriptWitness: change((tx.getInput(0).finalScriptWitness ?? []).map((x) => x.slice())) }, true);
      return hex.encode(tx.toBytes(true, true));
    };
    const stranger = new OwnersWallet();
    expect(
      codeOf(() =>
        verifySigned(
          p,
          withWitness((w) => w),
        ),
      ),
    ).toBeUndefined();
    const bad = [
      withWitness(([sig, key]) => [Uint8Array.from(sig as Uint8Array, (b, i) => (i === 20 ? b ^ 1 : b)), key as Uint8Array]),
      withWitness(([sig]) => [sig as Uint8Array, pubECDSA(randomBytes(32))]),
      withWitness(([sig, key]) => [Uint8Array.from([...(sig as Uint8Array).slice(0, -1), SigHash.NONE]), key as Uint8Array]),
      withWitness(([sig]) => [sig as Uint8Array]),
      hex.encode(finished.toBytes(true, false)),
      p.psbt,
    ];
    for (const text of bad) expect(codeOf(() => verifySigned(p, text))).toBe('NOT_FULLY_SIGNED');
    expect(() => stranger.sign(p.psbt)).toThrow();
    // A perfectly good signature, but by someone the coin does not belong to.
    const key = randomBytes(32);
    const forged = withWitness(() => {
      const spent = Transaction.fromPSBT(base64.decode(p.psbt)).getInput(0).witnessUtxo as { script: Uint8Array; amount: bigint };
      const hash = OutScript.decode(spent.script) as { hash: Uint8Array };
      const message = finished.preimageWitnessV0(0, OutScript.encode({ type: 'pkh', hash: hash.hash }), SigHash.ALL, spent.amount);
      return [Uint8Array.from([...signECDSA(message, key), SigHash.ALL]), pubECDSA(key)];
    });
    expect(codeOf(() => verifySigned(p, forged))).toBe('NOT_FULLY_SIGNED');
    // A genuine signature that leaves the outputs open would let anyone redirect the money.
    for (const weak of [SigHash.NONE, SigHash.SINGLE, SigHash.ALL_ANYONECANPAY]) {
      const open = (t: Transaction) => {
        for (let i = 0; i < t.inputsLength; i++) t.updateInput(i, { sighashType: weak });
      };
      const tx = owner.sign(p.psbt, open, [weak]);
      tx.finalize();
      expect(tx.id).toBe(p.txid);
      expect(codeOf(() => verifySigned(p, tx.hex))).toBe('NOT_FULLY_SIGNED');
    }
  });
  it('are refused when they are not payments at all', () => {
    for (const text of ['hello', '00', 'cHNidP8=', hex.encode(randomBytes(200)), base64.encode(randomBytes(200))])
      expect(codeOf(() => verifySigned(p, text))).toBe('UNREADABLE_PAYMENT');
  });
});
