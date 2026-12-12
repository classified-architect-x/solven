/**
 * Domain errors. Every error carries a stable machine-readable `code` so API
 * layers can map them to consistent responses without string matching.
 */
export class SolvenDomainError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = new.target.name;
    this.code = code;
  }
}

export class UnknownCurrencyError extends SolvenDomainError {
  constructor(code: string) {
    super('UNKNOWN_CURRENCY', `Unknown or unsupported currency: ${JSON.stringify(code)}`);
  }
}

export class InvalidAmountError extends SolvenDomainError {
  constructor(detail: string) {
    super('INVALID_AMOUNT', `Invalid amount: ${detail}`);
  }
}

export class PrecisionError extends SolvenDomainError {
  constructor(input: string, currency: string, exponent: number) {
    super(
      'PRECISION_EXCEEDED',
      `Amount ${input} has more than ${exponent} fractional digits allowed for ${currency}`,
    );
  }
}

export class CurrencyMismatchError extends SolvenDomainError {
  constructor(a: string, b: string) {
    super('CURRENCY_MISMATCH', `Currency mismatch: ${a} vs ${b}`);
  }
}

export class UnbalancedEntryError extends SolvenDomainError {
  readonly problems: readonly string[];
  constructor(problems: readonly string[]) {
    super('UNBALANCED_ENTRY', `Invalid journal entry: ${problems.join('; ')}`);
    this.problems = problems;
  }
}

export class IllegalTransitionError extends SolvenDomainError {
  constructor(from: string, to: string) {
    super('ILLEGAL_STATE_TRANSITION', `Illegal transaction state transition ${from} -> ${to}`);
  }
}

export class StaleDataError extends SolvenDomainError {
  constructor(detail: string) {
    super('STALE_DATA', detail);
  }
}
