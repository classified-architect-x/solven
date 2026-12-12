import type { Statement } from '../statements/statement.js';

/** Why a bank could not be read. The message is for people. */
export class BankProblem extends Error {
  override readonly name = 'BankProblem';
  /**
   * unreachable  it did not answer; trying again later may help
   * refused      it does not accept the keys, or does not know the account
   * unusable     it answered with something that cannot be trusted
   */
  readonly kind: 'unreachable' | 'refused' | 'unusable';

  constructor(kind: BankProblem['kind'], message: string) {
    super(message);
    this.kind = kind;
  }
}

export interface BankAccount {
  /** The bank's own identifier for it, which is not the account number. */
  readonly id: string;
  readonly number: string;
  readonly name: string;
}

/**
 * Reads one customer's accounts at one bank. There is deliberately nothing here
 * that could move money, so no mistake above it can.
 */
export interface BankReader {
  /** Sign in, and say whether these keys would also allow payments. */
  signIn(signal?: AbortSignal): Promise<{ canPay: boolean }>;
  accounts(signal?: AbortSignal): Promise<BankAccount[]>;
  /** The currency the bank keeps an account in. */
  currency(accountId: string, signal?: AbortSignal): Promise<string>;
  /** Everything booked on or after `since`, oldest first, checked against the bank's running balance. */
  statement(accountId: string, since: string, signal?: AbortSignal): Promise<Statement>;
}

/** A kind of bank that SOLVEN can read. The core never learns its name. */
export interface Bank {
  readonly id: string;
  readonly name: string;
  /** Only test banks, with made-up money, until PRODUCTION_READINESS.md is complete. */
  readonly mode: 'sandbox';
  /** Where the owner finds the keys. */
  readonly help: string;
  readonly keys: readonly { readonly id: string; readonly label: string }[];
  open(keys: Readonly<Record<string, string>>): BankReader;
}
