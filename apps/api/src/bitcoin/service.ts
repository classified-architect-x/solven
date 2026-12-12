import { createHash, randomUUID } from 'node:crypto';
import { money, type TransactionState, toDTO } from '@solven/core';
import { audit, type RequestMeta } from '../audit.js';
import type { Session } from '../auth/service.js';
import { type Tx, violatedConstraint } from '../db.js';
import { AppError, notFound } from '../errors.js';
import { balanceOf, lockAccounts } from '../ledger.js';
import { type AccessDeps, inOrganisation } from '../organisations/access.js';
import type { PaymentService } from '../payments/service.js';
import { envelopeKeyId, type Keyring, open, seal, secretContext } from '../security/envelope.js';
import type { BitcoinChain } from './chain.js';
import { parseDescriptor } from './descriptor.js';
import { BITCOIN_NETWORKS, type BitcoinNetworkId } from './network.js';
import { verifySigned } from './unsigned-payment.js';

const READ_LIMIT_MS = 90_000;

export type BitcoinChains = ReadonlyMap<BitcoinNetworkId, BitcoinChain>;

/** Watch-only wallets, and the steps a payment takes between approval and the Bitcoin network. */
export class BitcoinService {
  readonly #deps: AccessDeps;
  readonly #keyring: Keyring;
  readonly #chains: BitcoinChains;
  readonly #payments: PaymentService;

  constructor(deps: AccessDeps, keyring: Keyring, chains: BitcoinChains, payments: PaymentService) {
    this.#deps = deps;
    this.#keyring = keyring;
    this.#chains = chains;
    this.#payments = payments;
  }

  networks() {
    return Object.values(BITCOIN_NETWORKS).map((n) => ({
      id: n.id,
      name: n.name,
      currency: n.currency,
      mode: n.mode,
      confirmations: n.confirmations,
      sources: this.#chains.get(n.id)?.sourceNames ?? [],
    }));
  }

  async networkStatus(id: BitcoinNetworkId) {
    const view = await this.#chain(id).overview(AbortSignal.timeout(READ_LIMIT_MS));
    return {
      agree: view.agree,
      /** Satoshis per virtual byte. */
      feeRate: view.feeRate,
      readAt: new Date().toISOString(),
      sources: view.sources.map((s) => ({
        name: s.name,
        height: s.tip?.height ?? null,
        blockHash: s.tip?.hash ?? null,
        blockTime: s.tip ? new Date(s.tip.time * 1000).toISOString() : null,
        feeRate: s.feeRate,
      })),
    };
  }

  async transaction(id: BitcoinNetworkId, txid: string) {
    const chain = this.#chain(id);
    const { status, transaction } = await chain.lookUp(txid, AbortSignal.timeout(READ_LIMIT_MS));
    const view = (v: bigint) => toDTO(money(v, chain.network.currency));
    return {
      txid,
      state: status.state,
      confirmations: status.confirmations,
      needed: chain.network.confirmations,
      blockHeight: status.blockHeight,
      fee: transaction ? view(transaction.fee) : null,
      outputs: (transaction?.outputs ?? []).slice(0, 100).map((o) => ({ address: o.address, amount: view(o.value) })),
      sources: chain.sourceNames,
      readAt: new Date().toISOString(),
    };
  }

  async linkWallet(
    session: Session,
    orgId: string,
    input: { name: string; network: BitcoinNetworkId; descriptor: string; ledgerAccountId: string; feeAccountId: string },
    meta: RequestMeta,
  ): Promise<{ id: string; firstAddress: string }> {
    try {
      return await inOrganisation(this.#deps, session, orgId, 'wallets:manage', async (tx) => {
        const { network } = this.#chain(input.network);
        const wallet = parseDescriptor(network, input.descriptor);
        const accounts = await lockAccounts(tx, orgId, [input.ledgerAccountId, input.feeAccountId]);
        for (const [id, type, what] of [
          [input.ledgerAccountId, 'ASSET', 'An asset account holds the coins'],
          [input.feeAccountId, 'EXPENSE', 'An expense account records network fees'],
        ] as const) {
          const a = accounts.get(id);
          if (!a) throw notFound('Account');
          if (a.type !== type || a.currency !== network.currency || a.status !== 'active') {
            throw new AppError(422, 'WRONG_ACCOUNT', `${what}. It must be open and in ${network.currency}; ${a.name} is not.`);
          }
        }
        const id = randomUUID();
        const envelope = seal(this.#keyring, wallet.descriptor, secretContext.bitcoinWallet(orgId, id));
        await tx.query(
          `insert into bitcoin_wallets (id, org_id, name, network, currency, ledger_account_id, fee_account_id, descriptor_envelope, key_id, descriptor_hash, created_by)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
          [
            id,
            orgId,
            input.name.trim(),
            network.id,
            network.currency,
            input.ledgerAccountId,
            input.feeAccountId,
            envelope,
            envelopeKeyId(envelope),
            createHash('sha256').update(`${orgId}:${wallet.descriptor}`).digest('hex'),
            session.userId,
          ],
        );
        await audit(tx, meta, {
          orgId,
          userId: session.userId,
          action: 'bitcoin.wallet_linked',
          targetType: 'bitcoin_wallet',
          targetId: id,
          detail: { name: input.name.trim(), network: network.id, ledgerAccountId: input.ledgerAccountId },
        });
        return { id, firstAddress: wallet.derive(0, 0).address };
      });
    } catch (err) {
      if (violatedConstraint(err) === 'bitcoin_wallets_one_per_account') throw new AppError(409, 'ACCOUNT_LINKED', 'This account already has a wallet.');
      if (violatedConstraint(err) === 'bitcoin_wallets_linked_once') throw new AppError(409, 'WALLET_ALREADY_LINKED', 'This wallet is already linked.');
      throw err;
    }
  }

  async wallets(session: Session, orgId: string) {
    return inOrganisation(this.#deps, session, orgId, 'ledger:read', async (tx) => {
      const { rows } = await tx.query<{
        id: string;
        name: string;
        network: BitcoinNetworkId;
        currency: string;
        status: 'active' | 'archived';
        ledger_account_id: string;
        account: string;
        fee_account: string;
        confirmed: string | null;
        pending: string | null;
        block_height: number | null;
        refreshed_at: Date | null;
        unfinished: number;
      }>(
        `select w.id, w.name, w.network, w.currency, w.status, w.ledger_account_id, a.name as account, f.name as fee_account, w.confirmed::text, w.pending::text, w.block_height, w.refreshed_at,
                (select count(*)::int from bitcoin_payments p where p.wallet_id = w.id and p.closed_at is null) as unfinished
         from bitcoin_wallets w join ledger_accounts a on a.id = w.ledger_account_id join ledger_accounts f on f.id = w.fee_account_id
         where w.org_id = $1 order by w.status, w.created_at limit 100`,
        [orgId],
      );
      const views = [];
      for (const r of rows) {
        const view = (v: bigint) => toDTO(money(v, r.currency));
        const ledger = await balanceOf(tx, r.ledger_account_id);
        const held = r.confirmed === null || r.pending === null ? null : BigInt(r.confirmed) + BigInt(r.pending);
        views.push({
          id: r.id,
          name: r.name,
          network: r.network,
          status: r.status,
          account: r.account,
          feeAccount: r.fee_account,
          confirmed: r.confirmed === null ? null : view(BigInt(r.confirmed)),
          pending: r.pending === null ? null : view(BigInt(r.pending)),
          ledgerBalance: view(ledger),
          difference: held === null ? null : view(held - ledger),
          blockHeight: r.block_height,
          refreshedAt: r.refreshed_at?.toISOString() ?? null,
          unfinishedPayments: r.unfinished,
        });
      }
      return views;
    });
  }

  /** Read the wallet's balance from the network. A snapshot for people; payments always read afresh. */
  async refresh(session: Session, orgId: string, id: string): Promise<void> {
    await this.#open(session, orgId, id); // who may ask
    await this.readWallet(orgId, id);
  }

  /** The same reading, for a wallet that SOLVEN claimed itself. Not reachable from outside. */
  async readWallet(orgId: string, id: string): Promise<void> {
    const { network, wallet } = await this.#deps.db.transaction({ orgId }, (tx) => this.#load(tx, orgId, id));
    const scan = await this.#chain(network).scan(wallet, AbortSignal.timeout(READ_LIMIT_MS));
    await this.#deps.db.transaction({ orgId }, (tx) =>
      tx.query(
        `update bitcoin_wallets set confirmed = $3, pending = $4, next_receive = $5, block_height = $6, refreshed_at = now(), next_refresh_at = now() + interval '30 minutes'
         where org_id = $1 and id = $2`,
        [orgId, id, scan.confirmed.toString(), scan.pending.toString(), scan.nextReceive, scan.height],
      ),
    );
  }

  connectedNetworks(): BitcoinNetworkId[] {
    return [...this.#chains.keys()];
  }

  /** The next unused address of the wallet, worked out from its public key. */
  async receiveAddress(session: Session, orgId: string, id: string): Promise<{ address: string; index: number }> {
    const { wallet, nextReceive } = await this.#open(session, orgId, id);
    if (nextReceive === null) throw new AppError(409, 'REFRESH_FIRST', 'Read the wallet from the network first, so that SOLVEN knows which addresses are used.');
    return { address: wallet.derive(0, nextReceive).address, index: nextReceive };
  }

  async archive(session: Session, orgId: string, id: string, meta: RequestMeta): Promise<void> {
    await inOrganisation(this.#deps, session, orgId, 'wallets:manage', async (tx) => {
      const { rows } = await tx.query<{ ledger_account_id: string }>(
        `select ledger_account_id from bitcoin_wallets where org_id = $1 and id = $2 and status = 'active' for update`,
        [orgId, id],
      );
      if (!rows[0]) throw notFound('Wallet');
      await lockAccounts(tx, orgId, [rows[0].ledger_account_id]);
      const open = await tx.query(
        `select 1 from transactions where source_account_id = $1 and provider like 'bitcoin-%' and state not in ('SETTLED', 'FAILED', 'REJECTED', 'BLOCKED', 'CANCELLED') limit 1`,
        [rows[0].ledger_account_id],
      );
      if (open.rowCount) throw new AppError(409, 'WALLET_IN_USE', 'This wallet has payments that are not finished.');
      await tx.query(`update bitcoin_wallets set status = 'archived' where id = $1`, [id]);
      await audit(tx, meta, { orgId, userId: session.userId, action: 'bitcoin.wallet_archived', targetType: 'bitcoin_wallet', targetId: id });
    });
  }

  /**
   * Give out the unsigned payment. After this it may be signed and sent at any
   * moment without SOLVEN hearing of it, so it can no longer simply be withdrawn.
   */
  async giveOut(session: Session, orgId: string, transactionId: string, meta: RequestMeta): Promise<{ psbt: string; txid: string }> {
    return this.#payments.whileAllowed(session, orgId, transactionId, async (tx) => {
      const { rows } = await tx.query<{ psbt: string; txid: string }>(
        `update bitcoin_payments set released_at = coalesce(released_at, now()), released_by = coalesce(released_by, $3)
         where org_id = $1 and transaction_id = $2 and withdrawn_at is null and closed_at is null returning psbt, txid`,
        [orgId, transactionId, session.userId],
      );
      if (!rows[0]) throw notFound('Prepared Bitcoin payment');
      await audit(tx, meta, {
        orgId,
        userId: session.userId,
        action: 'bitcoin.payment_given_out',
        targetType: 'transaction',
        targetId: transactionId,
        detail: { txid: rows[0].txid },
      });
      return rows[0];
    });
  }

  /** Check a signed payment against the prepared one and hand it to the network. */
  async send(session: Session, orgId: string, transactionId: string, signed: string, meta: RequestMeta): Promise<{ sent: boolean; message: string }> {
    const { raw, network } = await this.#payments.whileAllowed(session, orgId, transactionId, async (tx) => {
      const { rows } = await tx.query<{ psbt: string; txid: string; released_at: Date | null; network: BitcoinNetworkId }>(
        `select p.psbt, p.txid, p.released_at, w.network from bitcoin_payments p join bitcoin_wallets w on w.id = p.wallet_id
         where p.org_id = $1 and p.transaction_id = $2 and p.withdrawn_at is null and p.closed_at is null for update of p`,
        [orgId, transactionId],
      );
      const p = rows[0];
      if (!p?.released_at) throw notFound('Bitcoin payment waiting for a signature');
      const checked = verifySigned(p, signed);
      await tx.query(
        'update bitcoin_payments set signed_tx = $3, broadcast_at = coalesce(broadcast_at, now()), broadcast_by = coalesce(broadcast_by, $4) where org_id = $1 and transaction_id = $2',
        [orgId, transactionId, checked, session.userId],
      );
      await tx.query(`update transactions set next_check_at = now() + interval '1 minute' where id = $1`, [transactionId]);
      await audit(tx, meta, { orgId, userId: session.userId, action: 'bitcoin.payment_sent', targetType: 'transaction', targetId: transactionId, detail: { txid: p.txid } });
      return { raw: checked, network: p.network };
    });
    // Already recorded as handed over, so a failure from here on is never mistaken for "not sent".
    const { sent, refusal } = await this.#chain(network).broadcast(raw, AbortSignal.timeout(READ_LIMIT_MS));
    if (sent) return { sent, message: 'The Bitcoin network has it. It is final after enough confirmations.' };
    if (refusal) return { sent, message: `The network did not accept it: ${refusal}. Check its status before doing anything else.` };
    return { sent, message: 'The network did not confirm that it received this. Check its status. Sending the same signed payment again is safe.' };
  }

  /** Give up a payment that nobody can have signed, because it never left SOLVEN. */
  async withdraw(session: Session, orgId: string, transactionId: string, meta: RequestMeta): Promise<{ state: TransactionState }> {
    await inOrganisation(this.#deps, session, orgId, 'transactions:execute', async (tx) => {
      const { rowCount } = await tx.query(
        'update bitcoin_payments set withdrawn_at = now() where org_id = $1 and transaction_id = $2 and released_at is null and withdrawn_at is null and closed_at is null',
        [orgId, transactionId],
      );
      if (rowCount) {
        await audit(tx, meta, { orgId, userId: session.userId, action: 'bitcoin.payment_withdrawn', targetType: 'transaction', targetId: transactionId });
        return;
      }
      const { rows } = await tx.query<{ given_out: boolean }>('select released_at is not null as given_out from bitcoin_payments where org_id = $1 and transaction_id = $2', [
        orgId,
        transactionId,
      ]);
      if (!rows[0]) throw notFound('Prepared Bitcoin payment');
      if (rows[0].given_out) {
        throw new AppError(
          409,
          'ALREADY_GIVEN_OUT',
          'This payment was already given out for signing, so SOLVEN cannot be sure it will never be sent. To cancel it for certain, send the same coins to yourself in your wallet. SOLVEN will notice.',
        );
      }
    });
    const { state } = await this.#payments.reconcile(session, orgId, transactionId, meta);
    return { state };
  }

  #chain(id: BitcoinNetworkId): BitcoinChain {
    const chain = this.#chains.get(id);
    if (!chain) throw new AppError(503, 'BITCOIN_NOT_CONFIGURED', 'This SOLVEN server is not connected to that Bitcoin network. See BITCOIN.md.');
    return chain;
  }

  #open(session: Session, orgId: string, id: string) {
    return inOrganisation(this.#deps, session, orgId, 'ledger:read', (tx) => this.#load(tx, orgId, id));
  }

  async #load(tx: Tx, orgId: string, id: string) {
    const { rows } = await tx.query<{ network: BitcoinNetworkId; descriptor_envelope: string; next_receive: number | null }>(
      `select network, descriptor_envelope, next_receive from bitcoin_wallets where org_id = $1 and id = $2 and status = 'active'`,
      [orgId, id],
    );
    const w = rows[0];
    if (!w) throw notFound('Wallet');
    const descriptor = open(this.#keyring, w.descriptor_envelope, secretContext.bitcoinWallet(orgId, id));
    return { network: w.network, wallet: parseDescriptor(BITCOIN_NETWORKS[w.network], descriptor), nextReceive: w.next_receive };
  }
}
