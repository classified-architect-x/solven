import { useState } from 'react';
import { renderSVG } from 'uqr';
import { type Account, type BitcoinNetwork, call, type Money } from '../api';
import { Amount, Area, Dialog, Field, Form, Loaded, Page, Panel, Select, Tag, useApp, useLoad, when } from '../ui';

interface Wallet {
  id: string;
  name: string;
  network: string;
  status: string;
  account: string;
  feeAccount: string;
  confirmed: Money | null;
  pending: Money | null;
  ledgerBalance: Money;
  difference: Money | null;
  refreshedAt: string | null;
  unfinishedPayments: number;
}

const Kind = ({ network }: { network: string }) => (network === 'mainnet' ? <Tag tone="info">Real bitcoin: view only</Tag> : <Tag tone="warn">Test coins, no value</Tag>);

/** Caught here as well as on the server, so that a key pasted by mistake never leaves this page. */
const holdsPrivateKey = (text: string) =>
  /(?<![1-9A-HJ-NP-Za-km-z])(?:[xyztuvYZUV]prv[1-9A-HJ-NP-Za-km-z]{20,}|[59KLc][1-9A-HJ-NP-Za-km-z]{50,51}(?![1-9A-HJ-NP-Za-km-z]))/.test(text) ||
  /^\s*(?:[a-z]{3,8}\s+){11,}[a-z]{3,8}\s*$/i.test(text);

export function Bitcoin() {
  const { url } = useApp();
  const networks = useLoad<{ networks: BitcoinNetwork[] }>('/v1/bitcoin/networks');
  const wallets = useLoad<{ wallets: Wallet[] }>(`${url}/bitcoin/wallets`);
  const [linking, setLinking] = useState(false);
  const [receiving, setReceiving] = useState<Wallet>();
  // The test network comes first, because it is the one that can do everything.
  const connected = (networks.data?.networks ?? []).filter((n) => n.sources.length > 0).sort((x, y) => Number(x.mode === 'live') - Number(y.mode === 'live'));
  return (
    <Page
      title="Bitcoin"
      actions={
        <button type="button" className="primary" disabled={!connected.length} onClick={() => setLinking(true)}>
          Link a wallet
        </button>
      }
    >
      <p className="strip">
        SOLVEN prepares payments and you sign them in your own wallet, so it never holds your keys or coins. Payments work with test coins only. Real bitcoin can be viewed, not
        sent.
      </p>
      {networks.data && !connected.length && <p className="strip bad">This SOLVEN server is not connected to any Bitcoin network yet. BITCOIN.md explains how to connect it.</p>}
      <Panel title="Wallets" flush>
        <Loaded from={wallets} isEmpty={(d) => d.wallets.length === 0} empty="No wallet is linked. Link one to see its balance and prepare payments from it.">
          {(d) => (
            <table>
              <thead>
                <tr>
                  <th>Wallet</th>
                  <th className="num">In the wallet</th>
                  <th className="num">In the ledger</th>
                  <th className="num">Difference</th>
                  <th>Last read</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {d.wallets.map((w) => (
                  <WalletRow key={w.id} wallet={w} reload={wallets.reload} onReceive={() => setReceiving(w)} />
                ))}
              </tbody>
            </table>
          )}
        </Loaded>
      </Panel>
      {connected.map((n) => (
        <NetworkPanel key={n.id} network={n} />
      ))}
      {connected.length > 0 && <LookUp networks={connected} />}
      {linking && <LinkWallet networks={connected} onClose={() => setLinking(false)} reload={wallets.reload} />}
      {receiving && <Receive wallet={receiving} onClose={() => setReceiving(undefined)} />}
    </Page>
  );
}

function WalletRow({ wallet: w, reload, onReceive }: { wallet: Wallet; reload: () => Promise<void>; onReceive: () => void }) {
  const { url } = useApp();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const act = (action: string) => async () => {
    setBusy(true);
    setError('');
    try {
      await call('POST', `${url}/bitcoin/wallets/${w.id}/${action}`);
      await reload();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const differs = w.difference !== null && w.difference.minor !== '0';
  return (
    <tr>
      <td>
        {w.name}
        <div className="row">
          <Kind network={w.network} />
          {w.status === 'archived' && <Tag>Unlinked</Tag>}
        </div>
        <span className="small muted">{w.account}</span>
      </td>
      <td className="num">
        {w.confirmed ? <Amount value={w.confirmed} /> : <span className="muted">Not read yet</span>}
        {w.pending && w.pending.minor !== '0' && (
          <div className="small muted">
            on its way: <Amount value={w.pending} />
          </div>
        )}
      </td>
      <td className="num">
        <Amount value={w.ledgerBalance} />
      </td>
      <td className="num">
        {w.difference && <Amount value={w.difference} />}
        {differs && (
          <div className="small">
            <a href="#/ledger">Post an entry to explain it</a>
          </div>
        )}
      </td>
      <td className="muted">
        {when(w.refreshedAt)}
        {error && <div className="error small">{error}</div>}
      </td>
      <td>
        {w.status === 'active' && (
          <div className="row">
            <button type="button" disabled={busy} onClick={act('refresh')}>
              {busy ? 'Reading…' : 'Read balance'}
            </button>
            <button type="button" disabled={!w.refreshedAt} onClick={onReceive}>
              Receive
            </button>
            {w.unfinishedPayments === 0 && (
              <button type="button" className="plain" disabled={busy} onClick={act('archive')}>
                Unlink
              </button>
            )}
          </div>
        )}
      </td>
    </tr>
  );
}

function Receive({ wallet, onClose }: { wallet: Wallet; onClose: () => void }) {
  const { url } = useApp();
  const next = useLoad<{ address: string; index: number }>(`${url}/bitcoin/wallets/${wallet.id}/receive`);
  return (
    <Dialog title={`Receive into ${wallet.name}`} onClose={onClose}>
      <Loaded from={next}>
        {(n) => (
          <div className="stack">
            <div>
              <Kind network={wallet.network} />
            </div>
            <img className="qr" alt="QR code of the address" src={`data:image/svg+xml,${encodeURIComponent(renderSVG(n.address))}`} />
            <p className="mono">{n.address}</p>
            <p className="muted small">
              This is receiving address number {n.index + 1} of your wallet. Before giving it to anyone, check that your own wallet shows the same address.
              {wallet.network !== 'mainnet' && ' Only ever send signet test coins to it. Real bitcoin sent here could be lost.'}
            </p>
          </div>
        )}
      </Loaded>
    </Dialog>
  );
}

function LinkWallet({ networks, onClose, reload }: { networks: BitcoinNetwork[]; onClose: () => void; reload: () => Promise<void> }) {
  const { url } = useApp();
  const accounts = useLoad<{ accounts: Account[] }>(`${url}/accounts`);
  const [networkId, setNetworkId] = useState((networks.find((n) => n.mode === 'sandbox') ?? networks[0])?.id ?? '');
  const [first, setFirst] = useState('');
  const network = networks.find((n) => n.id === networkId);
  if (!network) return null;
  const usable = (type: string) =>
    (accounts.data?.accounts ?? []).filter((a) => a.status === 'active' && a.type === type && a.currency === network.currency).map((a) => [a.id, a.name] as [string, string]);
  const [assets, expenses] = [usable('ASSET'), usable('EXPENSE')];
  const test = network.mode === 'sandbox';
  if (first) {
    return (
      <Dialog title="Check that it is your wallet" onClose={onClose}>
        <p>The first receiving address of this wallet is:</p>
        <p className="mono strip">{first}</p>
        <p className="muted">Open your own wallet and compare. If it is different, unlink this one and do not use it.</p>
        <div>
          <button type="button" className="primary" onClick={onClose}>
            It is the same
          </button>
        </div>
      </Dialog>
    );
  }
  return (
    <Dialog title="Link a wallet" onClose={onClose}>
      <Select
        label="Network"
        name="network"
        value={networkId}
        onChange={(e) => setNetworkId(e.target.value)}
        options={networks.map((n) => [n.id, n.mode === 'sandbox' ? n.name : `${n.name} (view only)`])}
      />
      {!accounts.data ? (
        <p className={accounts.error ? 'error' : 'muted'}>{accounts.error ?? 'Loading…'}</p>
      ) : !assets.length || !expenses.length ? (
        <Form
          key="accounts"
          label="Open the two accounts"
          submit={async () => {
            const code = test ? 'TEST-BITCOIN' : 'BITCOIN';
            const open = (suffix: string, name: string, type: string) =>
              call('POST', `${url}/accounts`, { code: `${code}${suffix}`, name: `${test ? 'Test bitcoin' : 'Bitcoin'}${name}`, type, currency: network.currency });
            if (!assets.length) await open('', '', 'ASSET');
            if (!expenses.length) await open('-FEES', ' network fees', 'EXPENSE');
            await accounts.reload();
          }}
        >
          <p className="muted">A wallet needs an asset account for its coins and an expense account for network fees, both in {network.currency}. SOLVEN can open them for you.</p>
        </Form>
      ) : (
        <Form
          key={networkId}
          label="Link wallet"
          submit={async (v) => {
            if (holdsPrivateKey(v.descriptor ?? ''))
              throw new Error(
                'That contains a private key or backup words. It was not sent anywhere. Paste only the public descriptor, and never type backup words into a website.',
              );
            const body = { name: v.name, network: networkId, descriptor: v.descriptor, ledgerAccountId: v.account, feeAccountId: v.fees };
            setFirst((await call<{ firstAddress: string }>('POST', `${url}/bitcoin/wallets`, body)).firstAddress);
            await reload();
          }}
        >
          <Field label="Name" name="name" maxLength={100} placeholder={test ? 'My test wallet' : 'My wallet'} />
          <Area
            label="Public descriptor"
            name="descriptor"
            rows={4}
            placeholder={`wpkh([…/84h/${test ? 1 : 0}h/0h]${test ? 'tpub' : 'xpub'}…/<0;1>/*)#…`}
            hint="In Sparrow Wallet: Settings, then the Descriptor box. It can show your balance and addresses but cannot spend."
          />
          <div className="fields">
            <Select label="Coins are recorded in" name="account" options={assets} />
            <Select label="Network fees are recorded in" name="fees" options={expenses} />
          </div>
        </Form>
      )}
    </Dialog>
  );
}

interface Status {
  agree: boolean;
  feeRate: number | null;
  readAt: string;
  sources: { name: string; height: number | null; blockTime: string | null; feeRate: number | null }[];
}

function NetworkPanel({ network }: { network: BitcoinNetwork }) {
  const status = useLoad<Status>(`/v1/bitcoin/networks/${network.id}/status`);
  const count = network.sources.length;
  return (
    <Panel
      title={network.name}
      flush
      actions={
        <>
          {status.data && (count === 1 ? <Tag>One source only</Tag> : status.data.agree ? <Tag tone="good">Sources agree</Tag> : <Tag tone="bad">Sources do not agree</Tag>)}
          <button type="button" className="plain" onClick={() => void status.reload()}>
            Check again
          </button>
        </>
      }
    >
      <Loaded from={status}>
        {(s) => (
          <table>
            <thead>
              <tr>
                <th>Source</th>
                <th className="num">Latest block</th>
                <th>Found</th>
                <th className="num">Fee it suggests</th>
              </tr>
            </thead>
            <tbody>
              {s.sources.map((x) => (
                <tr key={x.name}>
                  <td>{x.name}</td>
                  <td className="num">{x.height ?? <span className="error">No answer</span>}</td>
                  <td className="muted">{when(x.blockTime)}</td>
                  <td className="num">{x.feeRate === null ? '–' : `${Math.round(x.feeRate * 10) / 10} sat/vB`}</td>
                </tr>
              ))}
              <tr>
                <td className="muted small" colSpan={4}>
                  Read {when(s.readAt)}.{s.feeRate !== null && ` SOLVEN would use ${s.feeRate} sat/vB: the lowest suggestion, but at least 1.`} A payment is final after{' '}
                  {network.confirmations} confirmations
                  {count > 1 ? ', when every source agrees.' : '.'}
                </td>
              </tr>
            </tbody>
          </table>
        )}
      </Loaded>
    </Panel>
  );
}

interface Found {
  txid: string;
  state: string;
  confirmations: number;
  needed: number;
  blockHeight: number | null;
  fee: Money | null;
  outputs: { address: string | null; amount: Money }[];
  sources: string[];
}

function LookUp({ networks }: { networks: BitcoinNetwork[] }) {
  const [found, setFound] = useState<Found>();
  return (
    <Panel title="Look up a transaction">
      <div className="stack">
        <Form
          label="Look up"
          submit={async (v) => {
            setFound(undefined);
            setFound(await call<Found>('GET', `/v1/bitcoin/networks/${v.network}/transactions/${encodeURIComponent((v.txid ?? '').trim().toLowerCase())}`));
          }}
        >
          <div className="fields">
            <Select label="Network" name="network" options={networks.map((n) => [n.id, n.name])} />
            <Field label="Transaction id" name="txid" pattern="\s*[0-9a-fA-F]{64}\s*" title="64 characters, 0 to 9 and a to f" />
          </div>
        </Form>
        {found && (
          <dl>
            <dt>Status</dt>
            <dd>
              {found.state === 'absent' ? (
                <Tag>Not found by any source</Tag>
              ) : found.state === 'pending' ? (
                <Tag tone="warn">Seen, not final</Tag>
              ) : (
                <Tag tone={found.confirmations >= found.needed ? 'good' : 'warn'}>
                  {found.confirmations} confirmation{found.confirmations === 1 ? '' : 's'}
                </Tag>
              )}
            </dd>
            {found.blockHeight && (
              <>
                <dt>Block</dt>
                <dd>{found.blockHeight}</dd>
              </>
            )}
            {found.fee && (
              <>
                <dt>Network fee</dt>
                <dd>
                  <Amount value={found.fee} />
                </dd>
              </>
            )}
            {found.outputs.length > 0 && (
              <>
                <dt>Paid to</dt>
                <dd>
                  {found.outputs.map((o, i) => (
                    // Outputs never change order, and an address can appear twice.
                    // biome-ignore lint/suspicious/noArrayIndexKey: the position is the identity here
                    <div key={i}>
                      <Amount value={o.amount} /> <span className="mono">{o.address ?? 'no address'}</span>
                    </div>
                  ))}
                </dd>
              </>
            )}
            <dt>Asked</dt>
            <dd>{found.sources.join(' and ')}</dd>
          </dl>
        )}
      </div>
    </Panel>
  );
}
