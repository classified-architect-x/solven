import type { Database, Tx } from './db.js';
import { loggableError, type SecuritySignal } from './errors.js';

export interface RequestMeta {
  readonly requestId: string;
  readonly ip?: string | undefined;
  readonly userAgent?: string | undefined;
}

export interface AuditEntry {
  /** Absent for account-level events, which go on the platform chain. */
  readonly orgId?: string;
  /** Absent when SOLVEN did it by itself, as when following up a payment. */
  readonly userId?: string | undefined;
  readonly action: string;
  readonly targetType?: string;
  readonly targetId?: string;
  readonly detail?: Record<string, unknown>;
}

/**
 * Record an audit event in the caller's transaction, so a change and its audit
 * record either both happen or neither does. Never put secrets in `detail`.
 */
export async function audit(tx: Tx, meta: RequestMeta, e: AuditEntry): Promise<void> {
  await tx.query(
    `insert into audit_events (org_id, actor_type, actor_id, action, target_type, target_id, detail, request_id)
     values ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [e.orgId ?? null, e.userId ? 'user' : 'system', e.userId ?? 'solven', e.action, e.targetType ?? null, e.targetId ?? null, JSON.stringify(e.detail ?? {}), meta.requestId],
  );
}

export interface ErrorLog {
  error(obj: object, msg: string): void;
}

/** Writes security signals in their own transaction, independent of the request's. */
export class SecurityLog {
  readonly #db: Database;
  readonly #log: ErrorLog;

  constructor(db: Database, log: ErrorLog) {
    this.#db = db;
    this.#log = log;
  }

  /**
   * A failure to store the signal is logged but not thrown: the request has
   * already been refused, and the refusal must stand either way.
   */
  async record(meta: RequestMeta, s: SecuritySignal): Promise<void> {
    try {
      await this.#db.transaction({}, (tx) =>
        tx.query(
          `insert into security_events (severity, type, user_id, org_id, ip, request_id, detail)
           values ($1, $2, $3, $4, $5, $6, $7)`,
          [s.severity, s.type, s.userId ?? null, s.orgId ?? null, meta.ip ?? null, meta.requestId, JSON.stringify(s.detail ?? {})],
        ),
      );
    } catch (err) {
      this.#log.error({ err: loggableError(err), securityEvent: { type: s.type, severity: s.severity, userId: s.userId } }, 'security event could not be stored');
    }
  }
}
