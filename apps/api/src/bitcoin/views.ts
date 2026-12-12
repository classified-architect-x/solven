import { money, toDTO } from '@solven/core';
import type { Tx } from '../db.js';

export type BitcoinPaymentStatus = 'prepared' | 'given_out' | 'sent' | 'withdrawn' | 'finished';

/** What a person needs to compare with their own wallet before signing. */
export async function bitcoinPaymentView(tx: Tx, transactionId: string, currency: string) {
  const { rows } = await tx.query<{
    txid: string;
    recipient_address: string;
    amount: string;
    fee: string;
    virtual_size: number;
    change_address: string | null;
    change_amount: string;
    coins: number;
    prepared_at: Date;
    released_at: Date | null;
    broadcast_at: Date | null;
    withdrawn_at: Date | null;
    closed_at: Date | null;
    network: 'mainnet' | 'signet';
    wallet: string;
  }>(
    `select p.txid, p.recipient_address, p.amount::text, p.fee::text, p.virtual_size, p.change_address, p.change_amount::text,
            (select count(*)::int from bitcoin_payment_coins c where c.transaction_id = p.transaction_id) as coins,
            p.prepared_at, p.released_at, p.broadcast_at, p.withdrawn_at, p.closed_at, w.network, w.name as wallet
     from bitcoin_payments p join bitcoin_wallets w on w.id = p.wallet_id where p.transaction_id = $1`,
    [transactionId],
  );
  const p = rows[0];
  if (!p) return null;
  const view = (v: string) => toDTO(money(BigInt(v), currency));
  const status: BitcoinPaymentStatus = p.withdrawn_at ? 'withdrawn' : p.closed_at ? 'finished' : p.broadcast_at ? 'sent' : p.released_at ? 'given_out' : 'prepared';
  return {
    network: p.network,
    wallet: p.wallet,
    status,
    txid: p.txid,
    recipientAddress: p.recipient_address,
    amount: view(p.amount),
    fee: view(p.fee),
    change: p.change_address ? { address: p.change_address, amount: view(p.change_amount) } : null,
    coins: p.coins,
    virtualSize: p.virtual_size,
    preparedAt: p.prepared_at.toISOString(),
    givenOutAt: p.released_at?.toISOString() ?? null,
    sentAt: p.broadcast_at?.toISOString() ?? null,
  };
}
