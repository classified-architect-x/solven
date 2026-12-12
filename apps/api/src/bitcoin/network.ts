import { Address, NETWORK, OutScript, TEST_NETWORK } from '@scure/btc-signer';
import { AppError } from '../errors.js';

export const BITCOIN_NETWORK_IDS = ['mainnet', 'signet'] as const;
export type BitcoinNetworkId = (typeof BITCOIN_NETWORK_IDS)[number];

export interface BitcoinNetwork {
  readonly id: BitcoinNetworkId;
  readonly name: string;
  readonly currency: 'BTC' | 'TBTC';
  /** Payments on a `live` network are refused; see assertMayExecute. */
  readonly mode: 'live' | 'sandbox';
  readonly addresses: typeof NETWORK;
  /** Version bytes of extended keys (BIP 32). */
  readonly keyVersions: { readonly private: number; readonly public: number };
  /** Second step of a BIP 84 path. */
  readonly coinType: 0 | 1;
  /** Blocks, counting the one it is in, before a payment counts as final. */
  readonly confirmations: number;
}

export const BITCOIN_NETWORKS: Readonly<Record<BitcoinNetworkId, BitcoinNetwork>> = {
  mainnet: {
    id: 'mainnet',
    name: 'Bitcoin',
    currency: 'BTC',
    mode: 'live',
    addresses: NETWORK,
    keyVersions: { private: 0x0488ade4, public: 0x0488b21e },
    coinType: 0,
    confirmations: 6,
  },
  signet: {
    id: 'signet',
    name: 'Bitcoin test network (signet)',
    currency: 'TBTC',
    mode: 'sandbox',
    addresses: TEST_NETWORK,
    keyVersions: { private: 0x04358394, public: 0x043587cf },
    coinType: 1,
    confirmations: 2,
  },
};

export const networkForCurrency = (currency: string): BitcoinNetwork | undefined => Object.values(BITCOIN_NETWORKS).find((n) => n.currency === currency);

const PAYABLE = new Set(['pkh', 'sh', 'wpkh', 'wsh', 'tr']);

/**
 * Check an address, including its checksum and its network, and return it in
 * its usual form together with the script that pays it. Signet shares its
 * address format with the other Bitcoin test networks, so those cannot be
 * told apart; a real Bitcoin address never passes as a test one or the reverse.
 */
export function parseAddress(network: BitcoinNetwork, text: string): { address: string; script: Uint8Array } {
  const trimmed = text.trim();
  // Bech32 may be written all in capitals, as QR codes do. Anything mixed is a typing error.
  const address = trimmed === trimmed.toUpperCase() && trimmed.toLowerCase().startsWith(`${network.addresses.bech32}1`) ? trimmed.toLowerCase() : trimmed;
  try {
    const coder = Address(network.addresses);
    const decoded = coder.decode(address);
    if (PAYABLE.has(decoded.type) && coder.encode(decoded) === address) return { address, script: OutScript.encode(decoded) };
  } catch {
    // Fall through: every kind of mistake gets the same clear answer.
  }
  throw new AppError(
    422,
    'INVALID_ADDRESS',
    `This is not a valid address on the ${network.mode === 'live' ? 'Bitcoin' : 'Bitcoin test'} network. Copy it again rather than typing it.`,
  );
}
