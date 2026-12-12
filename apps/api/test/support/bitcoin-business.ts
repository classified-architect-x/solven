import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { type FakeBitcoin, OwnersWallet, strangersAddress } from './bitcoin.js';
import { Business, ok } from './business.js';
import type { World } from './harness.js';

const btc = (sats: bigint) => `${sats / 100_000_000n}.${(sats % 100_000_000n).toString().padStart(8, '0')}`;

/** A business with a linked test wallet holding confirmed coins that its ledger knows about. */
export class BitcoinBusiness {
  walletId = '';
  coins = '';
  fees = '';
  owed = '';
  readonly url: string;
  private constructor(
    readonly net: FakeBitcoin,
    readonly b: Business,
    readonly wallet: OwnersWallet,
  ) {
    this.url = `${b.url}/bitcoin/wallets`;
  }

  static async open(w: World, net: FakeBitcoin, values: bigint[] = [100_000n, 60_000n]): Promise<BitcoinBusiness> {
    const business = await Business.open(w);
    const x = new BitcoinBusiness(net, business, new OwnersWallet());
    x.coins = await x.account('COINS', 'ASSET');
    x.fees = await x.account('NETWORK-FEES', 'EXPENSE');
    x.owed = await x.account('OWED', 'EXPENSE');
    const equity = await x.account('COIN-CAPITAL', 'EQUITY');
    values.forEach((v, i) => void net.fund(x.wallet.address(0, i), v));
    net.mine();
    const total = values.reduce((s, v) => s + v, 0n);
    if (total) ok(await business.post(x.coins, equity, btc(total)));
    ok(await business.setLimits({ currency: 'TBTC', perTransactionMax: '0.01', dailyMax: '0.02', autoApproveMax: '0', dualApprovalMin: '0.009' }));
    x.walletId = ok(await x.link()).id;
    return x;
  }

  account = async (code: string, type: string, currency = 'TBTC'): Promise<string> =>
    ok(await this.b.owner.post(`${this.b.url}/accounts`, { code, name: code.toLowerCase(), type, currency })).id;

  link = (over: Record<string, unknown> = {}) =>
    this.b.owner.post(this.url, { name: 'Test wallet', network: 'signet', descriptor: this.wallet.descriptor, ledgerAccountId: this.coins, feeAccountId: this.fees, ...over });

  async recipient(address = strangersAddress(), currency = 'TBTC'): Promise<string> {
    const body = { name: `Supplier ${randomUUID().slice(0, 8)}`, country: 'ZA', currency, accountNumber: address };
    return ok(await this.b.treasurer.post(`${this.b.url}/recipients`, body)).id;
  }

  async propose(over: Record<string, unknown> = {}) {
    return this.b.propose({
      kind: 'external_payment',
      sourceAccountId: this.coins,
      destinationAccountId: this.owed,
      beneficiaryId: over.beneficiaryId ?? (await this.recipient()),
      amount: '0.0004',
      currency: 'TBTC',
      feeLimit: '0.00002',
      ...over,
    });
  }
  approved = (over: Record<string, unknown> = {}): Promise<string> => this.b.approved(this.propose(over));
  execute = (id: string) => this.b.act(id, 'execute', this.b.treasurer);
  async prepared(over: Record<string, unknown> = {}): Promise<string> {
    const id = await this.approved(over);
    expect(ok(await this.execute(id)).state).toBe('EXECUTING');
    return id;
  }
  step = (id: string, action: string, body?: unknown) => this.b.act(id, `bitcoin/${action}`, this.b.treasurer, body);
  async givenOut(over: Record<string, unknown> = {}): Promise<{ id: string; psbt: string; txid: string }> {
    const id = await this.prepared(over);
    return { id, ...ok(await this.step(id, 'unsigned')) };
  }
  send = (id: string, psbt: string) => this.step(id, 'signed', { signed: this.wallet.signed(psbt) });
  ask = async (id: string): Promise<{ state: string; answer: string }> => ok(await this.b.act(id, 'reconcile', this.b.treasurer));
  async refreshed(id = this.walletId) {
    ok(await this.b.owner.post(`${this.url}/${id}/refresh`));
    return ok(await this.b.owner.get(this.url)).wallets.find((x: { id: string }) => x.id === id);
  }
}
