import { useState } from 'react';
import { type BitcoinPayment, call, type TransactionDetail } from '../api';
import { Amount, Area, Form, useApp } from '../ui';

const bytesOf = (base64: string) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));

function save(psbt: string, reference: string): void {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([bytesOf(psbt)], { type: 'application/octet-stream' }));
  link.download = `${reference.replace(/[^A-Za-z0-9]+/g, '-').slice(0, 40) || 'payment'}.psbt`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
}

/** Wallets export either text or the raw file, so accept both. */
async function readSigned(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const binary = [0x70, 0x73, 0x62, 0x74, 0xff].every((b, i) => bytes[i] === b);
  if (!binary) return new TextDecoder().decode(bytes);
  let text = '';
  for (const b of bytes) text += String.fromCharCode(b);
  return btoa(text);
}

/** The steps between an approved payment and the Bitcoin network. */
export function BitcoinSteps({ t, b, reload }: { t: TransactionDetail; b: BitcoinPayment; reload: () => Promise<void> }) {
  const { url } = useApp();
  const [message, setMessage] = useState<{ text: string; good: boolean }>();
  const base = `${url}/transactions/${t.id}/bitcoin`;
  const open = t.state === 'EXECUTING' || t.state === 'OUTCOME_UNKNOWN';
  const download = async () => {
    save((await call<{ psbt: string }>('POST', `${base}/unsigned`)).psbt, t.reference);
    await reload();
  };
  return (
    <div className="stack">
      <dl>
        <dt>Pays to</dt>
        <dd className="mono">{b.recipientAddress}</dd>
        <dt>Amount</dt>
        <dd>
          <Amount value={b.amount} />
        </dd>
        <dt>Network fee</dt>
        <dd>
          <Amount value={t.feePaid ?? b.fee} /> {t.feeLimit && <span className="muted small">approved up to {t.feeLimit.amount}</span>}
        </dd>
        {b.change && (
          <>
            <dt>Back to you</dt>
            <dd>
              <Amount value={b.change.amount} /> <span className="mono">{b.change.address}</span>
            </dd>
          </>
        )}
        <dt>Transaction id</dt>
        <dd className="mono">{b.txid}</dd>
      </dl>
      {open && b.status === 'prepared' && (
        <>
          <p>The payment is ready but not signed. Download it, then open the file in {b.wallet}.</p>
          <div className="row">
            <Form label="Download to sign" submit={download} />
            <Form
              label="Withdraw"
              tone="danger"
              submit={async () => {
                await call('POST', `${base}/withdraw`);
                await reload();
              }}
            />
          </div>
          <p className="muted small">Once you have downloaded it, SOLVEN can no longer be sure it will never be sent, so it cannot be withdrawn here any more.</p>
        </>
      )}
      {open && (b.status === 'given_out' || b.status === 'sent') && (
        <>
          {b.status === 'given_out' && (
            <ol className="steps">
              <li>Open the downloaded file in {b.wallet}.</li>
              <li>Compare the address and amount on your wallet's screen with the ones above. Stop if anything differs.</li>
              <li>Sign it. Then send it from your wallet, or bring the signed file back here.</li>
            </ol>
          )}
          <Form
            label={b.status === 'sent' ? 'Send again' : 'Check and send'}
            tone={b.status === 'sent' ? '' : 'primary'}
            submit={async (v) => {
              setMessage(undefined);
              const file = (document.getElementById('signed-file') as HTMLInputElement | null)?.files?.[0];
              const signed = file ? await readSigned(file) : (v.signed ?? '');
              if (!signed.trim()) throw new Error('Choose the signed file or paste the signed payment first.');
              const res = await call<{ sent: boolean; message: string }>('POST', `${base}/signed`, { signed: signed.trim() });
              setMessage({ text: res.message, good: res.sent });
              await reload();
            }}
          >
            <label>
              Signed file
              <input id="signed-file" type="file" accept=".psbt,.txn,.txt" />
            </label>
            <Area label="Or paste the signed payment" name="signed" rows={3} required={false} />
          </Form>
          {message && (
            <p className={message.good ? 'notice' : 'error'} role="status">
              {message.text}
            </p>
          )}
          <Form label="Download it again" tone="plain" submit={download} />
          <p className="muted small">
            SOLVEN sends only the exact payment that was approved, and sending it twice cannot pay twice. To cancel it for certain, send the same coins to yourself in your wallet.
          </p>
        </>
      )}
    </div>
  );
}
