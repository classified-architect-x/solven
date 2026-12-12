import type { BitcoinNetworkId } from '../bitcoin/network.js';
import { networkForCurrency } from '../bitcoin/network.js';
import type { Tx } from '../db.js';
import { AppError } from '../errors.js';
import type { PaymentProvider } from './provider.js';

export interface PaymentRoute {
  readonly provider: PaymentProvider;
  /** Where network fees are recorded, for connections that have them. */
  readonly feeAccountId: string | null;
}

/** Decides which connection pays. The account money leaves from settles it; nobody picks it by hand. */
export class PaymentConnections {
  readonly #fallback: PaymentProvider;
  readonly #bitcoin: ReadonlyMap<BitcoinNetworkId, PaymentProvider>;

  constructor(fallback: PaymentProvider, bitcoin: ReadonlyMap<BitcoinNetworkId, PaymentProvider> = new Map()) {
    this.#fallback = fallback;
    this.#bitcoin = bitcoin;
  }

  all(): PaymentProvider[] {
    return [this.#fallback, ...this.#bitcoin.values()];
  }

  find(id: string): PaymentProvider | undefined {
    return this.all().find((p) => p.id === id);
  }

  async route(tx: Tx, orgId: string, sourceAccountId: string, currency: string): Promise<PaymentRoute> {
    const { rows } = await tx.query<{ network: BitcoinNetworkId; fee_account_id: string }>(
      `select network, fee_account_id from bitcoin_wallets where org_id = $1 and ledger_account_id = $2 and status = 'active'`,
      [orgId, sourceAccountId],
    );
    const wallet = rows[0];
    if (wallet) {
      const provider = this.#bitcoin.get(wallet.network);
      if (!provider) throw new AppError(503, 'BITCOIN_NOT_CONFIGURED', 'This SOLVEN server is not connected to that Bitcoin network. See BITCOIN.md.');
      return { provider, feeAccountId: wallet.fee_account_id };
    }
    if (networkForCurrency(currency)?.mode === 'sandbox') {
      throw new AppError(422, 'WALLET_NEEDED', 'Link a test wallet to this account on the Bitcoin page before paying from it.');
    }
    return { provider: this.#fallback, feeAccountId: null };
  }
}
