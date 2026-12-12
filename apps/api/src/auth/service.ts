import { audit, type RequestMeta, type SecurityLog } from '../audit.js';
import { type Database, type Tx, violatedConstraint } from '../db.js';
import { AppError, unauthenticated } from '../errors.js';
import { type Keyring, open, seal, secretContext } from '../security/envelope.js';
import { hashPassword, passwordProblem, verifyPassword } from '../security/passwords.js';
import { hashRecoveryCode, hashToken, newRecoveryCode, newToken } from '../security/tokens.js';
import { matchTotpStep, newTotpSecret, totpUri } from './totp.js';

export const SESSION_HOURS = 12;
export const IDLE_MINUTES = 30;
export const MFA_PENDING_MINUTES = 10;
/** Sensitive actions need a second factor entered within this window. */
export const STEP_UP_MINUTES = 10;
/** Failed attempts allowed before an account is paused, and the longest pause. */
export const MAX_ATTEMPTS = 5;
export const MAX_LOCK_SECONDS = 900;
const RECOVERY_CODE_COUNT = 10;

export interface Session {
  readonly id: string;
  readonly userId: string;
  readonly email: string;
  readonly displayName: string;
  /** Password accepted, second factor still outstanding. */
  readonly mfaPending: boolean;
  readonly mfaEnabled: boolean;
  readonly mfaVerifiedAt: Date | null;
  readonly createdAt: Date;
  readonly expiresAt: Date;
}

export interface IssuedSession {
  readonly token: string;
  readonly expiresAt: Date;
  readonly mfaRequired: boolean;
}

const invalidSignIn = (userId?: string) =>
  new AppError(401, 'INVALID_CREDENTIALS', 'The email or password is wrong, or the account is paused for a while after too many attempts.', {
    type: 'auth.sign_in_failed',
    severity: 'warning',
    userId,
  });

const invalidCode = (userId: string) =>
  new AppError(401, 'INVALID_MFA_CODE', 'That code was not accepted. Codes work once and expire quickly.', {
    type: 'auth.mfa_failed',
    severity: 'warning',
    userId,
  });

export const normaliseEmail = (email: string) => email.trim().toLowerCase();

export class AuthService {
  readonly #db: Database;
  readonly #keyring: Keyring;
  readonly #security: SecurityLog;
  readonly #clock: () => Date;
  /** Checked when an email is unknown, so both cases take about as long. */
  readonly #decoyHash: Promise<string>;

  constructor(deps: { db: Database; keyring: Keyring; security: SecurityLog; clock?: () => Date }) {
    this.#db = deps.db;
    this.#keyring = deps.keyring;
    this.#security = deps.security;
    this.#clock = deps.clock ?? (() => new Date());
    this.#decoyHash = hashPassword(newToken());
  }

  async register(input: { email: string; password: string; displayName: string }): Promise<{ id: string; email: string }> {
    const email = normaliseEmail(input.email);
    const problem = passwordProblem(input.password, email);
    if (problem) throw new AppError(422, 'WEAK_PASSWORD', problem);
    const passwordHash = await hashPassword(input.password);
    try {
      return await this.#db.transaction({ auth: true }, async (tx) => {
        const { rows } = await tx.query<{ id: string }>('insert into users (email, display_name, password_hash) values ($1, $2, $3) returning id', [
          email,
          input.displayName.trim(),
          passwordHash,
        ]);
        return { id: (rows[0] as { id: string }).id, email };
      });
    } catch (err) {
      if (violatedConstraint(err) === 'users_email_key') throw new AppError(409, 'EMAIL_IN_USE', 'An account with this email already exists.');
      throw err;
    }
  }

  async signIn(emailInput: string, password: string, meta: RequestMeta): Promise<IssuedSession> {
    const email = normaliseEmail(emailInput);
    const user = await this.#db.transaction({ auth: true }, async (tx) => {
      const { rows } = await tx.query<{ id: string; password_hash: string; status: string }>('select id, password_hash, status from users where email = $1', [email]);
      return rows[0];
    });
    if (!user) {
      await verifyPassword(password, await this.#decoyHash);
      throw invalidSignIn();
    }
    const allowed = await this.#takeAttempt(user.id, meta);
    const { valid, needsRehash } = await verifyPassword(password, user.password_hash);
    if (!allowed || !valid || user.status !== 'active') throw invalidSignIn(user.id);

    const upgraded = needsRehash ? await hashPassword(password) : undefined;
    return this.#db.transaction({ auth: true }, async (tx) => {
      if (upgraded) await tx.query('update users set password_hash = $2 where id = $1 and password_hash = $3', [user.id, upgraded, user.password_hash]);
      const mfaRequired = await this.#hasTotp(tx, user.id);
      // With a second factor outstanding the attempt stays counted, so knowing
      // the password does not give unlimited guesses at the code.
      if (!mfaRequired) await this.#clearAttempts(tx, user.id);
      return this.#issue(tx, user.id, meta, { pending: mfaRequired, mfaVerifiedAt: null });
    });
  }

  /** Look up the session for a cookie value; null when missing, expired or revoked. */
  async resolve(token: string): Promise<Session | null> {
    return this.#db.transaction({ auth: true }, async (tx) => {
      const { rows } = await tx.query<{
        id: string;
        user_id: string;
        email: string;
        display_name: string;
        mfa_pending: boolean;
        mfa_enabled: boolean;
        mfa_verified_at: Date | null;
        created_at: Date;
        expires_at: Date;
        stale: boolean;
      }>(
        `select s.id, s.user_id, u.email, u.display_name, s.mfa_pending, s.mfa_verified_at, s.created_at, s.expires_at,
                exists (select 1 from user_totp t where t.user_id = u.id and t.confirmed_at is not null) as mfa_enabled,
                s.last_seen_at < now() - interval '1 minute' as stale
         from sessions s join users u on u.id = s.user_id
         where s.token_hash = $1 and s.revoked_at is null and s.expires_at > now()
           and s.last_seen_at > now() - make_interval(mins => $2) and u.status = 'active'`,
        [hashToken(token), IDLE_MINUTES],
      );
      const s = rows[0];
      if (!s) return null;
      if (s.stale) await tx.query('update sessions set last_seen_at = now() where id = $1', [s.id]);
      return {
        id: s.id,
        userId: s.user_id,
        email: s.email,
        displayName: s.display_name,
        mfaPending: s.mfa_pending,
        mfaEnabled: s.mfa_enabled,
        mfaVerifiedAt: s.mfa_verified_at,
        createdAt: s.created_at,
        expiresAt: s.expires_at,
      };
    });
  }

  async signOut(session: Session): Promise<void> {
    await this.#db.transaction({ auth: true }, (tx) => this.#revoke(tx, session.id, 'signed_out'));
  }

  async listSessions(session: Session) {
    return this.#db.transaction({ auth: true }, async (tx) => {
      const { rows } = await tx.query<{ id: string; created_at: Date; last_seen_at: Date; expires_at: Date; ip: string | null; user_agent: string | null }>(
        `select id, created_at, last_seen_at, expires_at, host(ip) as ip, user_agent from sessions
         where user_id = $1 and revoked_at is null and expires_at > now() and last_seen_at > now() - make_interval(mins => $2)
         order by last_seen_at desc limit 100`,
        [session.userId, IDLE_MINUTES],
      );
      return rows.map((r) => ({
        id: r.id,
        createdAt: r.created_at,
        lastSeenAt: r.last_seen_at,
        expiresAt: r.expires_at,
        ip: r.ip,
        userAgent: r.user_agent,
        current: r.id === session.id,
      }));
    });
  }

  async revokeSession(session: Session, targetId: string): Promise<void> {
    await this.#db.transaction({ auth: true }, async (tx) => {
      const { rowCount } = await tx.query(`update sessions set revoked_at = now(), revoked_reason = 'revoked_by_user' where id = $1 and user_id = $2 and revoked_at is null`, [
        targetId,
        session.userId,
      ]);
      if (!rowCount) throw new AppError(404, 'NOT_FOUND', 'Session was not found.');
    });
  }

  async changePassword(session: Session, current: string, next: string, meta: RequestMeta): Promise<IssuedSession> {
    await this.#confirmPassword(session, current, meta);
    const problem = passwordProblem(next, session.email);
    if (problem) throw new AppError(422, 'WEAK_PASSWORD', problem);
    if (next === current) throw new AppError(422, 'WEAK_PASSWORD', 'Choose a password you are not already using.');
    const hash = await hashPassword(next);
    return this.#db.transaction({ auth: true }, async (tx) => {
      await tx.query('update users set password_hash = $2, password_changed_at = now() where id = $1', [session.userId, hash]);
      await this.#revokeAll(tx, session.userId, 'password_changed');
      await audit(tx, meta, { userId: session.userId, action: 'account.password_changed' });
      return this.#issue(tx, session.userId, meta, { pending: false, mfaVerifiedAt: session.mfaVerifiedAt, expiresAt: session.expiresAt });
    });
  }

  /** Start enrolment. The secret is shown once and is inactive until confirmed. */
  async beginTotp(session: Session, password: string, meta: RequestMeta): Promise<{ secret: string; uri: string }> {
    if (session.mfaEnabled) throw new AppError(409, 'MFA_ALREADY_ENABLED', 'Two-step verification is already on.');
    await this.#confirmPassword(session, password, meta);
    const secret = newTotpSecret();
    const envelope = seal(this.#keyring, secret, secretContext.totp(session.userId));
    await this.#db.transaction({ auth: true }, async (tx) => {
      const { rowCount } = await tx.query(
        `insert into user_totp (user_id, secret_envelope) values ($1, $2)
         on conflict (user_id) do update set secret_envelope = excluded.secret_envelope, last_used_step = null, created_at = now()
         where user_totp.confirmed_at is null`,
        [session.userId, envelope],
      );
      if (!rowCount) throw new AppError(409, 'MFA_ALREADY_ENABLED', 'Two-step verification is already on.');
    });
    return { secret, uri: totpUri(secret, session.email) };
  }

  /** Finish enrolment: proves the app works, signs out other devices, returns recovery codes once. */
  async confirmTotp(session: Session, code: string, meta: RequestMeta): Promise<IssuedSession & { recoveryCodes: string[] }> {
    await this.#requireAttempt(session.userId, meta);
    const recoveryCodes = Array.from({ length: RECOVERY_CODE_COUNT }, newRecoveryCode);
    return this.#db.transaction({ auth: true }, async (tx) => {
      const { rows } = await tx.query<{ secret_envelope: string; confirmed_at: Date | null }>('select secret_envelope, confirmed_at from user_totp where user_id = $1 for update', [
        session.userId,
      ]);
      const row = rows[0];
      if (!row) throw new AppError(409, 'MFA_NOT_STARTED', 'Start two-step verification setup first.');
      if (row.confirmed_at) throw new AppError(409, 'MFA_ALREADY_ENABLED', 'Two-step verification is already on.');
      const step = matchTotpStep(open(this.#keyring, row.secret_envelope, secretContext.totp(session.userId)), code, this.#clock());
      if (step === null) throw invalidCode(session.userId);
      await tx.query('update user_totp set confirmed_at = now(), last_used_step = $2 where user_id = $1', [session.userId, step]);
      await tx.query('delete from recovery_codes where user_id = $1', [session.userId]);
      await tx.query('insert into recovery_codes (user_id, code_hash) select $1, unnest($2::bytea[])', [session.userId, recoveryCodes.map(hashRecoveryCode)]);
      await this.#clearAttempts(tx, session.userId);
      await this.#revokeAll(tx, session.userId, 'mfa_enabled');
      await audit(tx, meta, { userId: session.userId, action: 'account.mfa_enabled' });
      const issued = await this.#issue(tx, session.userId, meta, { pending: false, mfaVerifiedAt: 'now', expiresAt: session.expiresAt });
      return { ...issued, recoveryCodes };
    });
  }

  /** Turn two-step verification off. Callers must first require a recent second factor. */
  async disableTotp(session: Session, password: string, meta: RequestMeta): Promise<void> {
    await this.#confirmPassword(session, password, meta);
    await this.#db.transaction({ auth: true }, async (tx) => {
      const { rowCount } = await tx.query('delete from user_totp where user_id = $1 and confirmed_at is not null', [session.userId]);
      if (!rowCount) throw new AppError(409, 'MFA_NOT_ENABLED', 'Two-step verification is not on for this account.');
      await tx.query('delete from recovery_codes where user_id = $1', [session.userId]);
      await audit(tx, meta, { userId: session.userId, action: 'account.mfa_disabled' });
    });
    await this.#security.record(meta, { type: 'auth.mfa_disabled', severity: 'critical', userId: session.userId });
  }

  /**
   * Enter a second factor: completes sign-in, or refreshes it before a sensitive
   * action. The session token is replaced each time so an earlier copy of it
   * never gains the extra authority.
   */
  async verifyMfa(session: Session, code: string, meta: RequestMeta): Promise<IssuedSession & { recoveryCodeUsed: boolean }> {
    if (!session.mfaEnabled) throw new AppError(409, 'MFA_NOT_ENABLED', 'Two-step verification is not on for this account.');
    await this.#requireAttempt(session.userId, meta);
    const result = await this.#db.transaction({ auth: true }, async (tx) => {
      const usedTotp = await this.#consumeTotp(tx, session.userId, code);
      const recoveryCodeUsed = !usedTotp && (await this.#consumeRecoveryCode(tx, session.userId, code));
      if (!usedTotp && !recoveryCodeUsed) throw invalidCode(session.userId);
      await this.#clearAttempts(tx, session.userId);
      // Checked again here: the session may have been revoked since it was read.
      if (!(await this.#revoke(tx, session.id, 'replaced_after_mfa'))) throw unauthenticated();
      if (recoveryCodeUsed) await audit(tx, meta, { userId: session.userId, action: 'account.recovery_code_used' });
      const issued = await this.#issue(tx, session.userId, meta, {
        pending: false,
        mfaVerifiedAt: 'now',
        ...(session.mfaPending ? {} : { expiresAt: session.expiresAt }),
      });
      return { ...issued, recoveryCodeUsed };
    });
    if (result.recoveryCodeUsed) await this.#security.record(meta, { type: 'auth.recovery_code_used', severity: 'warning', userId: session.userId });
    return result;
  }

  /** Throws unless a second factor was entered recently in this session. */
  requireRecentMfa(session: Session): void {
    if (!session.mfaEnabled) {
      throw new AppError(403, 'MFA_ENROLMENT_REQUIRED', 'Turn on two-step verification before doing this.');
    }
    const age = session.mfaVerifiedAt ? this.#clock().getTime() - session.mfaVerifiedAt.getTime() : Number.POSITIVE_INFINITY;
    if (age > STEP_UP_MINUTES * 60_000) {
      throw new AppError(403, 'MFA_STEP_UP_REQUIRED', 'Enter a two-step verification code again before doing this.');
    }
  }

  // -- internals ---------------------------------------------------------------

  /**
   * Count an attempt before checking it, in its own committed transaction, so
   * parallel guesses cannot slip past the limit. False while the account is paused.
   */
  async #takeAttempt(userId: string, meta: RequestMeta): Promise<boolean> {
    const row = await this.#db.transaction({ auth: true }, async (tx) => {
      const { rows } = await tx.query<{ failed_attempts: number }>(
        `update users set failed_attempts = failed_attempts + 1,
           locked_until = case when failed_attempts + 1 >= $2
             then now() + make_interval(secs => least($3, 30 * power(2, least(failed_attempts + 1 - $2, 10)))) end
         where id = $1 and (locked_until is null or locked_until <= now())
         returning failed_attempts`,
        [userId, MAX_ATTEMPTS, MAX_LOCK_SECONDS],
      );
      return rows[0];
    });
    if (row && row.failed_attempts === MAX_ATTEMPTS) {
      await this.#security.record(meta, { type: 'auth.account_paused', severity: 'critical', userId, detail: { attempts: row.failed_attempts } });
    }
    return row !== undefined;
  }

  async #requireAttempt(userId: string, meta: RequestMeta): Promise<void> {
    if (!(await this.#takeAttempt(userId, meta))) {
      throw new AppError(429, 'TOO_MANY_ATTEMPTS', 'Too many attempts. Wait a few minutes and try again.', { type: 'auth.attempt_while_paused', severity: 'warning', userId });
    }
  }

  async #clearAttempts(tx: Tx, userId: string): Promise<void> {
    await tx.query('update users set failed_attempts = 0, locked_until = null where id = $1', [userId]);
  }

  async #confirmPassword(session: Session, password: string, meta: RequestMeta): Promise<void> {
    await this.#requireAttempt(session.userId, meta);
    const stored = await this.#db.transaction({ auth: true }, async (tx) => {
      const { rows } = await tx.query<{ password_hash: string }>('select password_hash from users where id = $1', [session.userId]);
      return rows[0]?.password_hash;
    });
    if (!stored || !(await verifyPassword(password, stored)).valid) {
      throw new AppError(401, 'INVALID_PASSWORD', 'That password is not correct.', { type: 'auth.password_check_failed', severity: 'warning', userId: session.userId });
    }
    await this.#db.transaction({ auth: true }, (tx) => this.#clearAttempts(tx, session.userId));
  }

  async #hasTotp(tx: Tx, userId: string): Promise<boolean> {
    const { rowCount } = await tx.query('select 1 from user_totp where user_id = $1 and confirmed_at is not null', [userId]);
    return rowCount === 1;
  }

  async #consumeTotp(tx: Tx, userId: string, code: string): Promise<boolean> {
    const { rows } = await tx.query<{ secret_envelope: string }>('select secret_envelope from user_totp where user_id = $1 and confirmed_at is not null', [userId]);
    if (!rows[0]) return false;
    const step = matchTotpStep(open(this.#keyring, rows[0].secret_envelope, secretContext.totp(userId)), code, this.#clock());
    if (step === null) return false;
    const { rowCount } = await tx.query('update user_totp set last_used_step = $2 where user_id = $1 and (last_used_step is null or last_used_step < $2)', [userId, step]);
    return rowCount === 1;
  }

  async #consumeRecoveryCode(tx: Tx, userId: string, code: string): Promise<boolean> {
    const { rowCount } = await tx.query('update recovery_codes set used_at = now() where user_id = $1 and code_hash = $2 and used_at is null', [userId, hashRecoveryCode(code)]);
    return rowCount === 1;
  }

  async #revoke(tx: Tx, sessionId: string, reason: string): Promise<boolean> {
    const { rowCount } = await tx.query('update sessions set revoked_at = now(), revoked_reason = $2 where id = $1 and revoked_at is null', [sessionId, reason]);
    return rowCount === 1;
  }

  async #revokeAll(tx: Tx, userId: string, reason: string): Promise<void> {
    await tx.query('update sessions set revoked_at = now(), revoked_reason = $2 where user_id = $1 and revoked_at is null', [userId, reason]);
  }

  async #issue(tx: Tx, userId: string, meta: RequestMeta, o: { pending: boolean; mfaVerifiedAt: Date | 'now' | null; expiresAt?: Date }): Promise<IssuedSession> {
    const token = newToken();
    const verifiedAt = o.mfaVerifiedAt === 'now' ? this.#clock() : o.mfaVerifiedAt;
    const minutes = o.pending ? MFA_PENDING_MINUTES : SESSION_HOURS * 60;
    const { rows } = await tx.query<{ expires_at: Date }>(
      `insert into sessions (user_id, token_hash, mfa_pending, mfa_verified_at, expires_at, ip, user_agent)
       values ($1, $2, $3, $4, coalesce($5, now() + make_interval(mins => $6)), $7, $8) returning expires_at`,
      [userId, hashToken(token), o.pending, verifiedAt, o.expiresAt ?? null, minutes, meta.ip ?? null, meta.userAgent?.slice(0, 300) ?? null],
    );
    return { token, expiresAt: (rows[0] as { expires_at: Date }).expires_at, mfaRequired: o.pending };
  }
}
