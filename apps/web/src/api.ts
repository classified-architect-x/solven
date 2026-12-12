export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** Set by the app: asks for a two-step code, and resolves true once it was accepted. */
let askForCode: () => Promise<boolean> = async () => false;
export const onStepUp = (fn: () => Promise<boolean>) => {
  askForCode = fn;
};

async function once<T>(method: string, path: string, body: unknown, headers: Record<string, string>): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers: { ...(method === 'GET' ? {} : { 'x-solven-csrf': '1' }), ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch {
    throw new ApiError(0, 'OFFLINE', 'SOLVEN could not be reached. If you were sending something, check its status before trying again.');
  }
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (res.ok) return data as T;
  const e = data?.error;
  const fields = e?.fields?.length ? ` ${e.fields.map((f: { path: string; message: string }) => `${f.path}: ${f.message}`).join('; ')}` : '';
  throw new ApiError(res.status, e?.code ?? 'UNKNOWN', `${e?.message ?? 'Something went wrong.'}${fields}`);
}

export async function call<T = unknown>(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
  try {
    return await once<T>(method, path, body, headers);
  } catch (err) {
    if (err instanceof ApiError && err.code === 'MFA_STEP_UP_REQUIRED' && (await askForCode())) return once<T>(method, path, body, headers);
    throw err;
  }
}

export interface Money {
  amount: string;
  minor: string;
  currency: string;
}
export interface Me {
  id: string;
  email: string;
  displayName: string;
  mfaPending: boolean;
  mfaEnabled: boolean;
}
export interface Organisation {
  id: string;
  name: string;
  role: string;
  status: string;
}
export interface Account {
  id: string;
  code: string;
  name: string;
  type: string;
  currency: string;
  status: string;
  frozen: boolean;
  ledgerBalance: Money;
  held: Money;
  available: Money;
}
export interface Recipient {
  id: string;
  name: string;
  country: string;
  currency: string;
  accountHint: string;
  status: string;
  detailsChangedAt: string | null;
}
export interface Transaction {
  id: string;
  kind: string;
  state: string;
  amount: Money;
  feeLimit: Money | null;
  feePaid: Money | null;
  reference: string;
  provider: string;
  providerMode: string;
  providerReference: string | null;
  outcomeNote: string | null;
  lastCheckedAt: string | null;
  lastAnswer: string | null;
  initiatedBy: { id: string; name: string };
  reviewedBy: string | null;
  source: string;
  destination: string;
  beneficiary: string | null;
  requiredApprovals: number;
  approvalCount: number;
  entryNumber: number | null;
  createdAt: string;
  executedAt: string | null;
  finishedAt: string | null;
}
export interface Alerts {
  alerts: { id: string; severity: 'info' | 'warning' | 'critical'; message: string; link: string; openedAt: string; canDismiss: boolean }[];
  tracking: { state: 'on' | 'late' | 'paused' | 'off'; lastRunAt: string | null; sendingFailedSince: string | null };
}
export interface StatementAccount {
  id: string;
  code: string;
  name: string;
  currency: string;
  status: string;
  bankAccount: string | null;
  imports: number;
  coveredTo: string | null;
  gap: Money | null;
  openLines: number;
  overdueEntries: number;
  readFromBank: boolean;
}
export interface MoneyLine {
  date: string;
  description: string;
  amount: Money;
}
export interface BankLine extends MoneyLine {
  id: string;
  opening: boolean;
  candidates: { id: string; entryNumber: number; date: string; description: string }[];
  openPayment: { id: string; reference: string } | null;
}
export interface LedgerLine extends MoneyLine {
  id: string;
  entryNumber: number;
  overdue: boolean;
}
export interface StatementDetail {
  account: { id: string; name: string; currency: string; bankAccount: string | null };
  covered: { from: string; to: string } | null;
  bankBalance: { amount: Money; on: string; later: Money } | null;
  ledgerBalance: Money;
  gap: Money | null;
  ready: number;
  bank: { total: number; sum: Money; lines: BankLine[] };
  ledger: { total: number; sum: Money; overdue: number; lines: LedgerLine[] };
  matches: { id: string; how: 'automatic' | 'manual' | 'recorded'; by: string; at: string; bank: MoneyLine[]; ledger: (MoneyLine & { entryNumber: number })[] }[];
  imports: {
    id: string;
    fileName: string;
    format: string;
    from: string;
    to: string;
    closing: Money | null;
    checked: boolean;
    added: number;
    importedBy: string;
    importedAt: string;
    canRemove: boolean;
  }[];
}
export interface CsvLayout {
  delimiter: string;
  skip: number;
  date: number | null;
  description: number[];
  amount: number | null;
  direction: number | null;
  moneyIn: number | null;
  moneyOut: number | null;
  balance: number | null;
  dateOrder: string | null;
  decimal: string | null;
  plusIsOut: boolean;
}
export interface StatementPreview {
  format: string;
  csv: { columns: string[]; sample: string[][]; layout: CsvLayout; problem: string | null } | null;
  statement: {
    bankAccount: string | null;
    from: string;
    to: string;
    opening: Money | null;
    closing: Money | null;
    checked: boolean;
    notes: string[];
    moneyIn: { count: number; total: Money };
    moneyOut: { count: number; total: Money };
    fresh: number;
    known: number;
    suspectedTotal: number;
    suspected: (MoneyLine & { likeDate: string; likeDescription: string })[];
    gapAfter: Money | null;
    lines: MoneyLine[];
  } | null;
}
export interface Bank {
  id: string;
  name: string;
  help: string;
  keys: { id: string; label: string }[];
}
export interface BankFeed {
  id: string;
  ledgerAccountId: string;
  ledgerAccount: string;
  bankAccount: string;
  startsOn: string;
  lastReadAt: string | null;
  failingSince: string | null;
  stoppedAt: string | null;
  note: string | null;
}
export interface BankConnection {
  id: string;
  bank: string;
  bankName: string;
  name: string;
  canPay: boolean;
  keysErased: boolean;
  createdBy: string;
  feeds: BankFeed[];
}
export interface BitcoinNetwork {
  id: string;
  name: string;
  currency: string;
  mode: 'sandbox' | 'live';
  confirmations: number;
  sources: string[];
}
export interface BitcoinPayment {
  wallet: string;
  status: 'prepared' | 'given_out' | 'sent' | 'withdrawn' | 'finished';
  txid: string;
  recipientAddress: string;
  amount: Money;
  fee: Money;
  change: { address: string; amount: Money } | null;
}
export interface TransactionDetail extends Transaction {
  bitcoin: BitcoinPayment | null;
  history: { seq: number; from: string | null; to: string; reason: string; actor: string; at: string }[];
  approvals: { name: string; note: string | null; at: string }[];
  evaluation: {
    stage: string;
    decision: string;
    at: string;
    checks: { id: string; passed: boolean; message: string }[];
    risk: { level: string; score: number; factors: { code: string; explanation: string }[] } | null;
  } | null;
}
export interface Order {
  id: string;
  number: string;
  supplier: string;
  currency: string;
  status: string;
  expectedOn: string | null;
  createdBy: string;
  approvedBy: string | null;
  delivery: string;
  late: boolean;
  total: Money;
  lines: { id: string; description: string; quantity: number; unitPrice: Money; received: number; invoiced: number }[];
}
export interface Invoice {
  id: string;
  number: string;
  supplier: string;
  orderNumber: string;
  total: Money;
  dueOn: string | null;
  status: string;
  discrepancies: { code: string; explanation: string }[];
  transactionId: string | null;
  paymentState: string | null;
  overdue: boolean;
}
