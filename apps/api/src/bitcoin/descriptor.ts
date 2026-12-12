import { HDKey } from '@scure/bip32';
import { p2wpkh } from '@scure/btc-signer';
import { AppError } from '../errors.js';
import type { BitcoinNetwork } from './network.js';

/** 0 = addresses given to others, 1 = change (BIP 84). */
export type Chain = 0 | 1;

export interface DerivedAddress {
  readonly chain: Chain;
  readonly index: number;
  readonly address: string;
  readonly script: Uint8Array;
  readonly publicKey: Uint8Array;
  /** Full path from the master key, so that the owner's wallet recognises its own coins. */
  readonly path: number[];
}

/** Everything needed to watch a wallet, and nothing that can spend from it. */
export interface WatchOnlyWallet {
  readonly descriptor: string;
  readonly fingerprint: number;
  derive(chain: Chain, index: number): DerivedAddress;
}

const HARDENED = 0x80000000;
const INPUT = `0123456789()[],'/*abcdefgh@:$%{}IJKLMNOPQRSTUVWXYZ&+-.;<=>?!^_|~ijklmnopqrstuvwxyzABCDEFGH\`#"\\ `;
const CHECKSUM = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const GENERATOR = [0xf5dee51989n, 0xa9fdca3312n, 0x1bab10e32dn, 0x3706b1677an, 0x644d626ffdn];

/** The descriptor checksum defined in BIP 380, or undefined for text it does not cover. */
export function descriptorChecksum(payload: string): string | undefined {
  const symbols: number[] = [];
  let groups: number[] = [];
  for (const c of payload) {
    const at = INPUT.indexOf(c);
    if (at < 0) return undefined;
    symbols.push(at & 31);
    groups.push(at >> 5);
    if (groups.length === 3) {
      symbols.push((groups[0] as number) * 9 + (groups[1] as number) * 3 + (groups[2] as number));
      groups = [];
    }
  }
  if (groups.length === 1) symbols.push(groups[0] as number);
  else if (groups.length === 2) symbols.push((groups[0] as number) * 3 + (groups[1] as number));
  let check = 1n;
  for (const value of [...symbols, 0, 0, 0, 0, 0, 0, 0, 0]) {
    const top = check >> 35n;
    check = ((check & 0x7ffffffffn) << 5n) ^ BigInt(value);
    for (const [i, g] of GENERATOR.entries()) if ((top >> BigInt(i)) & 1n) check ^= g;
  }
  check ^= 1n;
  return Array.from({ length: 8 }, (_, i) => CHECKSUM[Number((check >> BigInt(5 * (7 - i))) & 31n)]).join('');
}

const refuse = (message: string) => new AppError(422, 'INVALID_DESCRIPTOR', message);
const SHAPE = /^wpkh\(\[([0-9a-f]{8})\/84h\/([01])h\/(\d{1,9})h\]([1-9A-HJ-NP-Za-km-z]{100,120})\/(?:<0;1>|0)\/\*\)$/;

const BASE58 = '[1-9A-HJ-NP-Za-km-z]';
/**
 * The start of an extended private key (BIP 32 and SLIP 132), or a single key in
 * wallet import format. Both must begin where the text does or after another kind
 * of character: the same letters turn up by chance inside about one public key in 300.
 */
const PRIVATE = new RegExp(`(?<!${BASE58})(?:[xyztuvYZUV]prv${BASE58}{20,}|[59KLc]${BASE58}{50,51}(?!${BASE58}))`);
const WORDS = /^\s*(?:[a-z]{3,8}\s+){11,}[a-z]{3,8}\s*$/i;

/** Whether text holds something that could spend money: a private key, or the words of a wallet backup. */
export const looksSecret = (text: string): boolean => PRIVATE.test(text) || WORDS.test(text);

/**
 * Read a watch-only output descriptor for a native SegWit wallet, as wallets
 * export it: wpkh([fingerprint/84h/1h/0h]tpub.../<0;1>/*)#checksum
 */
export function parseDescriptor(network: BitcoinNetwork, text: string): WatchOnlyWallet {
  if (looksSecret(text)) {
    throw new AppError(
      422,
      'PRIVATE_KEY_REFUSED',
      'That contains a private key or backup words. SOLVEN did not keep it, but treat it as exposed: move the coins to a new wallet. Only ever paste the public descriptor here.',
      { type: 'bitcoin.private_key_refused', severity: 'critical' },
    );
  }
  const trimmed = text.trim();
  const [payload = '', checksum, ...rest] = trimmed.split('#');
  if (!checksum || rest.length) throw refuse('Copy the whole descriptor, including the # and the eight characters after it.');
  if (descriptorChecksum(payload) !== checksum) throw refuse('The checksum does not match, so part of the descriptor is missing or changed. Copy it again.');
  const normal = payload.replaceAll("'", 'h').replace(/^wpkh\(\[([0-9a-fA-F]{8})/, (m) => m.toLowerCase());
  const match = SHAPE.exec(normal);
  if (!match) throw refuse('SOLVEN supports single-signature native SegWit wallets: wpkh([…/84h/…]…/<0;1>/*). Choose "Native Segwit (P2WPKH)" in your wallet.');
  const [, fingerprint = '', coinType, account = '', key = ''] = match;
  let root: HDKey;
  try {
    root = HDKey.fromExtendedKey(key, network.keyVersions);
  } catch {
    throw refuse(`This descriptor does not belong to ${network.name}.`);
  }
  if (root.privateKey) throw refuse('Only a public descriptor can be used.');
  if (Number(coinType) !== network.coinType) throw refuse(`This descriptor does not belong to ${network.name}.`);
  if (root.depth !== 3) throw refuse('The key in this descriptor is not an account key.');

  const chains = [root.deriveChild(0), root.deriveChild(1)] as const;
  const account84 = [84 + HARDENED, network.coinType + HARDENED, Number(account) + HARDENED];
  const body = normal.replace(/\/0\/\*\)$/, '/<0;1>/*)');
  return {
    descriptor: `${body}#${descriptorChecksum(body)}`,
    fingerprint: Number.parseInt(fingerprint, 16),
    derive(chain, index) {
      const { publicKey } = chains[chain].deriveChild(index);
      if (!publicKey) throw new Error('Address derivation failed.');
      const { address, script } = p2wpkh(publicKey, network.addresses);
      if (!address) throw new Error('Address derivation failed.');
      return { chain, index, address, script, publicKey, path: [...account84, chain, index] };
    },
  };
}
