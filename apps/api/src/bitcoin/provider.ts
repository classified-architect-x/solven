import { getCurrency } from '@solven/core';
import { type Database, type Tx, violatedConstraint } from '../db.js';
import { AppError } from '../errors.js';
import type { LookupResult, PaymentInstruction, PaymentProvider, SubmitResult } from '../payments/provider.js';
import { type Keyring, open, secretContext } from '../security/envelope.js';
import { type BitcoinChain, MAX_ADDRESSES, type WalletScan } from './chain.js';
import { parseDescriptor, type WatchOnlyWallet } from './descriptor.js';
import { parseAddress } from './network.js';
import type { SourceTransaction } from './source.js';
import { buildUnsigned, type PaymentRequest, type ProvenCoin, selectCoins, type UnsignedPayment } from './unsigned-payment.js';

interface LinkedWallet {
  readonly id: string;
  readonly wallet: WatchOnlyWallet;
}

/** How many addresses to try when deciding whether an output is the owner's own: more than SOLVEN will ever follow. */
const OWN_ADDRESSES = MAX_ADDRESSES + 100;

/**
 * Pays in bitcoin without ever being able to spend it. "Submitting" prepares an
 * unsigned payment; the owner signs it in their own wallet. From then on only
 * the network can say what happened, and that is the only thing believed here.
 */
export class BitcoinProvider implements PaymentProvider {
  readonly id: string;
  readonly name: string;
  readonly mode: 'live' | 'sandbox';
  readonly timeoutMs = 90_000;
  /** "No such payment" means it was never prepared, so nobody can have signed it. */
  readonly absenceIsFinalAfterMs = 0;
  readonly #chain: BitcoinChain;
  readonly #db: Database;
  readonly #keyring: Keyring;

  constructor(chain: BitcoinChain, db: Database, keyring: Keyring) {
    this.#chain = chain;
    this.#db = db;
    this.#keyring = keyring;
    this.id = `bitcoin-${chain.network.id}`;
    this.name = chain.network.name;
    this.mode = chain.network.mode;
  }

  async submit(i: PaymentInstruction, signal: AbortSignal): Promise<SubmitResult> {
    return (await this.prepare(i, signal))();
  }

  /** Choose coins and build the payment. Reads the network; stores and sends nothing. */
  async prepare(i: PaymentInstruction, signal: AbortSignal): Promise<() => Promise<SubmitResult>> {
    const { network } = this.#chain;
    if (i.amount.currency !== network.currency || getCurrency(network.currency).exponent !== 8) throw new Error('This payment is in another currency.');
    const { script, address } = parseAddress(network, i.beneficiary.accountNumber);
    const { linked, reserved, changeInUse } = await this.#db.transaction({ orgId: i.orgId }, async (tx) => {
      const found = await this.#walletFor(tx, i.orgId, i.sourceAccountId);
      const coins = await tx.query<{ coin: string }>(`select txid || ':' || vout as coin from bitcoin_payment_coins where wallet_id = $1 and reserved`, [found.id]);
      const change = await tx.query<{ change_index: number }>('select change_index from bitcoin_payments where wallet_id = $1 and closed_at is null and change_index is not null', [
        found.id,
      ]);
      return { linked: found, reserved: new Set(coins.rows.map((r) => r.coin)), changeInUse: new Set(change.rows.map((r) => r.change_index)) };
    });
    const [scan, feeRate] = await Promise.all([this.#chain.scan(linked.wallet, signal), this.#chain.feeRate(signal)]);
    if (owns(linked.wallet, scan, script)) {
      throw new AppError(409, 'PAYING_YOURSELF', 'This address belongs to the same wallet. Check the recipient. Nothing was prepared.');
    }
    let changeIndex = scan.nextChange;
    while (changeInUse.has(changeIndex)) changeIndex++;
    const request: PaymentRequest = { script, amount: i.amount.amount, feeLimit: i.feeLimit, feeRate, change: linked.wallet.derive(1, changeIndex) };

    // Only confirmed coins: one that is still unconfirmed could disappear, and the payment with it.
    const usable = scan.coins.filter((c) => c.height !== null && !reserved.has(`${c.txid}:${c.vout}`));
    const proven = await this.#prove(usable, request, scan.height, signal);
    const payment = buildUnsigned(selectCoins(proven, request), request, linked.wallet.fingerprint);
    return () => this.#store(i, linked.id, address, changeIndex, request, payment);
  }

  /** What the network knows about a payment. Never sends anything. */
  async lookup(transactionId: string, orgId: string, signal: AbortSignal): Promise<LookupResult> {
    const found = await this.#db.transaction({ orgId }, async (tx) => {
      const { rows } = await tx.query<{
        wallet_id: string;
        txid: string;
        recipient_address: string;
        amount: string;
        fee: string;
        released_at: Date | null;
        broadcast_at: Date | null;
        withdrawn_at: Date | null;
      }>(
        'select wallet_id, txid, recipient_address, amount::text, fee::text, released_at, broadcast_at, withdrawn_at from bitcoin_payments where org_id = $1 and transaction_id = $2',
        [orgId, transactionId],
      );
      const payment = rows[0];
      if (!payment) return null;
      const coins = await tx.query<{ txid: string; vout: number }>('select txid, vout from bitcoin_payment_coins where transaction_id = $1 order by txid, vout', [transactionId]);
      return { payment, coins: coins.rows, linked: await this.#wallet(tx, orgId, payment.wallet_id) };
    });
    if (!found) return { status: 'not_found' };
    const { payment: p, coins, linked } = found;
    if (p.withdrawn_at) return { status: 'failed', reason: 'Withdrawn before it was given out for signing, so it can never be sent.' };
    const waiting = (note: string, underWay = false): LookupResult => ({ status: 'accepted', reference: p.txid, note, underWay });
    const needed = this.#chain.network.confirmations;
    // It never left SOLVEN, so the network has nothing to tell.
    if (!p.released_at) return waiting('Prepared. It has not been given out for signing yet.');

    const status = await this.#chain.status(p.txid, signal);
    if (status.state === 'confirmed' && status.confirmations >= needed) return { status: 'settled', reference: p.txid, fee: BigInt(p.fee) };
    if (status.state === 'confirmed') return waiting(`In a block, with ${status.confirmations} of ${needed} confirmations.`, true);
    if (status.state === 'pending') return waiting('The network has seen it, but it is not in a block yet.', true);

    // Nobody knows this transaction. If its coins were spent by another one that
    // is final, this one can never happen. Until then, a signed copy still could.
    for (const coin of coins) {
      const other = await this.#chain.spender(coin.txid, coin.vout, signal);
      if (!other || other === p.txid) continue;
      const seen = await this.#chain.lookUp(other, signal);
      if (seen.status.state !== 'confirmed' || seen.status.confirmations < needed || !seen.transaction) {
        return waiting(`Your wallet used the same coins in another transaction, ${other}. Waiting for that one to be final.`);
      }
      return this.#replacedBy(seen.transaction, linked.wallet, p.recipient_address, BigInt(p.amount));
    }
    if (p.broadcast_at) return waiting('It was handed to the network, but the network does not show it yet. Nothing is lost: sending the same signed payment again is safe.');
    return waiting('Waiting for you to sign it in your wallet and send it.');
  }

  /**
   * The owner's wallet spent the coins in a different transaction. Raising the
   * fee does that, and it is still the same payment. Anything else is not.
   */
  #replacedBy(other: SourceTransaction, wallet: WatchOnlyWallet, recipient: string, amount: bigint): LookupResult {
    const paid = Buffer.from(parseAddress(this.#chain.network, recipient).script).toString('hex');
    const own = ownScripts(wallet);
    const toRecipient = other.outputs.filter((o) => o.script === paid);
    const rest = other.outputs.filter((o) => o.script !== paid);
    if (toRecipient.length === 1 && toRecipient[0]?.value === amount && rest.every((o) => own.has(o.script))) return { status: 'settled', reference: other.txid, fee: other.fee };
    const what = toRecipient.length
      ? `Your wallet paid this recipient in a different way, in transaction ${other.txid}. Do not pay again: look at that transaction and record it by hand.`
      : `Never paid: your wallet used the same coins for a different transaction, ${other.txid}, which does not pay this recipient.`;
    return { status: 'failed', reason: what };
  }

  /** Check as many of the largest coins as the payment could need, and no more. */
  async #prove(coins: WalletScan['coins'], request: PaymentRequest, height: number, signal: AbortSignal): Promise<ProvenCoin[]> {
    const { coins: wanted } = selectCoins(coins, request);
    const isWanted = new Set(wanted.map((c) => `${c.txid}:${c.vout}`));
    const proven = await this.#chain.prove(
      coins.filter((c) => isWanted.has(`${c.txid}:${c.vout}`)),
      height,
      signal,
    );
    // A coin that may not be spent yet was left out, so look at all of them.
    return proven.length === wanted.length ? proven : this.#chain.prove(coins, height, signal);
  }

  async #store(i: PaymentInstruction, walletId: string, address: string, changeIndex: number, request: PaymentRequest, p: UnsignedPayment): Promise<SubmitResult> {
    const change = p.change > 0n ? [changeIndex, request.change.address] : [null, null];
    try {
      await this.#db.transaction({ orgId: i.orgId }, async (tx) => {
        await tx.query(
          `insert into bitcoin_payments (transaction_id, org_id, wallet_id, txid, psbt, recipient_address, amount, fee, virtual_size, change_index, change_address, change_amount)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
          [i.idempotencyKey, i.orgId, walletId, p.txid, p.psbt, address, i.amount.amount.toString(), p.fee.toString(), p.virtualSize, ...change, p.change.toString()],
        );
        for (const c of p.coins) {
          await tx.query('insert into bitcoin_payment_coins (transaction_id, org_id, wallet_id, txid, vout, value) values ($1, $2, $3, $4, $5, $6)', [
            i.idempotencyKey,
            i.orgId,
            walletId,
            c.txid,
            c.vout,
            c.value.toString(),
          ]);
        }
      });
    } catch (err) {
      // Rolled back, and never shown to anyone, so it certainly was not sent.
      if (violatedConstraint(err) === 'bitcoin_coin_reserved_once') {
        return { status: 'failed', reason: 'Another payment took the same coins a moment earlier. Nothing was sent. Propose this payment again.' };
      }
      throw err;
    }
    return { status: 'accepted', reference: p.txid, note: 'Prepared. Now sign it in your wallet.' };
  }

  async #walletFor(tx: Tx, orgId: string, accountId: string): Promise<LinkedWallet> {
    const { rows } = await tx.query<{ id: string }>(`select id from bitcoin_wallets where org_id = $1 and ledger_account_id = $2 and network = $3 and status = 'active'`, [
      orgId,
      accountId,
      this.#chain.network.id,
    ]);
    if (!rows[0]) throw new AppError(409, 'WALLET_NEEDED', 'No wallet is linked to this account any more.');
    return this.#wallet(tx, orgId, rows[0].id);
  }

  async #wallet(tx: Tx, orgId: string, id: string): Promise<LinkedWallet> {
    const { rows } = await tx.query<{ descriptor_envelope: string }>('select descriptor_envelope from bitcoin_wallets where org_id = $1 and id = $2', [orgId, id]);
    if (!rows[0]) throw new Error('The wallet of a Bitcoin payment is missing.');
    return { id, wallet: parseDescriptor(this.#chain.network, open(this.#keyring, rows[0].descriptor_envelope, secretContext.bitcoinWallet(orgId, id))) };
  }
}

const hexOf = (script: Uint8Array) => Buffer.from(script).toString('hex');

function owns(wallet: WatchOnlyWallet, scan: WalletScan, script: Uint8Array): boolean {
  const wanted = hexOf(script);
  const upTo = (n: number) => Array.from({ length: n }, (_, i) => i);
  return (
    upTo(scan.nextReceive + 20).some((i) => hexOf(wallet.derive(0, i).script) === wanted) || upTo(scan.nextChange + 20).some((i) => hexOf(wallet.derive(1, i).script) === wanted)
  );
}

/** Scripts of the wallet's own addresses, worked out only as far as they are asked for. */
function ownScripts(wallet: WatchOnlyWallet): { has(script: string): boolean } {
  const known = new Set<string>();
  let next = 0;
  return {
    has(script) {
      for (; next < OWN_ADDRESSES && !known.has(script); next++) for (const chain of [0, 1] as const) known.add(hexOf(wallet.derive(chain, next).script));
      return known.has(script);
    },
  };
}
