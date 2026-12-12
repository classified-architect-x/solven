import { isRole, type Permission, ROLE_PERMISSIONS, type Role } from '@solven/core';
import type { AuthService, Session } from '../auth/service.js';
import type { Database, Tx } from '../db.js';
import { AppError, notFound } from '../errors.js';

/** Permissions whose use always needs a recently entered second factor. */
export const STEP_UP_PERMISSIONS: ReadonlySet<Permission> = new Set<Permission>([
  'org:manage',
  'members:manage',
  'transactions:approve',
  'transactions:execute',
  'transactions:reconcile',
  'beneficiaries:manage',
  'policies:manage',
  'wallets:manage',
  'ledger:post',
  'ledger:accounts:manage',
  'supply:approve',
  'controls:unfreeze',
  'credentials:manage',
  'agents:manage',
]);

export interface Member {
  readonly userId: string;
  readonly role: Role;
  readonly permissions: ReadonlySet<Permission>;
}

export interface AccessDeps {
  readonly db: Database;
  readonly auth: AuthService;
}

/**
 * The single way into organisation data. Opens a transaction scoped to the
 * organisation, confirms membership and permission from the database, and only
 * then runs `fn`. Someone who is not a member gets the same answer as for an
 * organisation that does not exist.
 */
export async function inOrganisation<T>(deps: AccessDeps, session: Session, orgId: string, permission: Permission, fn: (tx: Tx, member: Member) => Promise<T>): Promise<T> {
  return deps.db.transaction({ userId: session.userId, orgId }, async (tx) => {
    const { rows } = await tx.query<{ role: string; status: string }>(
      `select m.role, o.status from organisation_members m join organisations o on o.id = m.org_id
       where m.org_id = $1 and m.user_id = $2`,
      [orgId, session.userId],
    );
    const row = rows[0];
    if (!row || !isRole(row.role)) throw notFound('Organisation');
    const permissions = ROLE_PERMISSIONS[row.role];
    if (!permissions.has(permission)) {
      throw new AppError(403, 'PERMISSION_DENIED', 'Your role does not allow this.', {
        type: 'access.denied',
        severity: 'warning',
        userId: session.userId,
        orgId,
        detail: { permission, role: row.role },
      });
    }
    // Freezing must stay possible everywhere, including in a suspended organisation.
    if (row.status !== 'active' && !permission.endsWith(':read') && permission !== 'controls:freeze') {
      throw new AppError(403, 'ORGANISATION_SUSPENDED', 'This organisation is suspended and can only be viewed.');
    }
    if (STEP_UP_PERMISSIONS.has(permission)) deps.auth.requireRecentMfa(session);
    return fn(tx, { userId: session.userId, role: row.role, permissions }).catch((err: unknown) => {
      throw attributed(err, session.userId, orgId);
    });
  });
}

/** Say who and which organisation a refusal was about, once membership is known. */
export function attributed(err: unknown, userId: string, orgId: string): unknown {
  if (!(err instanceof AppError) || !err.signal || err.signal.orgId) return err;
  return new AppError(err.status, err.code, err.message, { ...err.signal, userId, orgId });
}

/**
 * Whether someone may give, change or take away `role`. They must already hold
 * every permission the role carries, and only people who can manage the
 * organisation itself may deal with owners and admins.
 */
export function canManageRole(actor: Member, role: Role): boolean {
  if ((role === 'owner' || role === 'admin') && !actor.permissions.has('org:manage')) return false;
  return [...ROLE_PERMISSIONS[role]].every((p) => actor.permissions.has(p));
}
