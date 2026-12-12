import pg from 'pg';

export interface SecuritySignal {
  readonly type: string;
  readonly severity: 'info' | 'warning' | 'critical';
  readonly userId?: string | undefined;
  /** Set only for an organisation the caller is known to belong to. */
  readonly orgId?: string | undefined;
  readonly detail?: Record<string, unknown>;
}

/** An expected refusal. `message` is shown to the caller, so it must be safe to show. */
export class AppError extends Error {
  override readonly name = 'AppError';
  readonly status: number;
  readonly code: string;
  readonly signal: SecuritySignal | undefined;

  constructor(status: number, code: string, message: string, signal?: SecuritySignal) {
    super(message);
    this.status = status;
    this.code = code;
    this.signal = signal;
  }
}

export const unauthenticated = () => new AppError(401, 'UNAUTHENTICATED', 'Sign in to continue.');
export const notFound = (what: string) => new AppError(404, 'NOT_FOUND', `${what} was not found.`);

const CONNECTION_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND', '57P01', '57P02', '57P03', '53300', '08000', '08003', '08006']);

/** The database could not be reached or dropped the connection mid-request. */
export function isDatabaseUnavailable(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as { code?: unknown }).code;
  if (typeof code === 'string' && CONNECTION_CODES.has(code)) return true;
  return !(err instanceof pg.DatabaseError) && /connection terminated|timeout exceeded when trying to connect|client has encountered a connection error/i.test(err.message);
}

const BUSY_CODES = new Set(['57014', '55P03', '25P03', '40P01', '40001']);

/**
 * PostgreSQL gave up on the transaction: a time limit, a lock it could not get
 * or a conflict. It has been rolled back, so none of it took effect.
 */
export function isDatabaseBusy(err: unknown): boolean {
  return err instanceof pg.DatabaseError && err.code !== undefined && BUSY_CODES.has(err.code);
}

/** Error fields that are safe to log. PostgreSQL's `detail` can quote row values. */
export function loggableError(err: unknown): Record<string, unknown> {
  if (!(err instanceof Error)) return { type: typeof err };
  const { code, constraint, table, routine } = err as { code?: unknown; constraint?: unknown; table?: unknown; routine?: unknown };
  return { type: err.name, message: err.message, code, constraint, table, routine, stack: err.stack };
}
