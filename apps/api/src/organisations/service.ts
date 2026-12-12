import { randomUUID } from 'node:crypto';
import { isRole, type Role } from '@solven/core';
import { audit, type RequestMeta } from '../audit.js';
import { normaliseEmail, type Session } from '../auth/service.js';
import { setScope, type Tx, violatedConstraint } from '../db.js';
import { AppError, notFound } from '../errors.js';
import { hashToken, newToken } from '../security/tokens.js';
import { type AccessDeps, canManageRole, inOrganisation, type Member } from './access.js';

const INVITATION_DAYS = 7;

const roleNotAllowed = (member: Member, orgId: string, role: Role) =>
  new AppError(403, 'ROLE_NOT_ALLOWED', `Your role cannot manage the ${role} role.`, {
    type: 'access.role_escalation_refused',
    severity: 'critical',
    userId: member.userId,
    orgId,
    detail: { role, actorRole: member.role },
  });

export class OrganisationService {
  readonly #deps: AccessDeps;

  constructor(deps: AccessDeps) {
    this.#deps = deps;
  }

  async create(session: Session, name: string, meta: RequestMeta): Promise<{ id: string; name: string; role: Role }> {
    const id = randomUUID();
    const clean = name.trim();
    return this.#deps.db.transaction({ userId: session.userId, orgId: id }, async (tx) => {
      await tx.query('insert into organisations (id, name, created_by) values ($1, $2, $3)', [id, clean, session.userId]);
      await tx.query(`insert into organisation_members (org_id, user_id, role, added_by) values ($1, $2, 'owner', $2)`, [id, session.userId]);
      await audit(tx, meta, { orgId: id, userId: session.userId, action: 'organisation.created', targetType: 'organisation', targetId: id, detail: { name: clean } });
      return { id, name: clean, role: 'owner' as const };
    });
  }

  async list(session: Session) {
    return this.#deps.db.transaction({ userId: session.userId }, async (tx) => {
      const { rows } = await tx.query<{ id: string; name: string; status: 'active' | 'suspended'; role: Role }>(
        `select o.id, o.name, o.status, m.role from organisation_members m join organisations o on o.id = m.org_id
         where m.user_id = $1 order by o.name, o.id limit 200`,
        [session.userId],
      );
      return rows;
    });
  }

  async members(session: Session, orgId: string) {
    return inOrganisation(this.#deps, session, orgId, 'org:read', async (tx) => {
      const { rows } = await tx.query<{ user_id: string; email: string; display_name: string; role: Role; created_at: Date }>(
        `select m.user_id, u.email, u.display_name, m.role, m.created_at
         from organisation_members m join users u on u.id = m.user_id where m.org_id = $1 order by m.created_at, m.user_id limit 1000`,
        [orgId],
      );
      return rows.map((r) => ({ userId: r.user_id, email: r.email, displayName: r.display_name, role: r.role, joinedAt: r.created_at }));
    });
  }

  /**
   * Create an invitation and return its token once. SOLVEN sends no email yet, so
   * the inviter passes the token on. Accepting needs both the token and an account
   * with the invited address: holding an account alone proves nothing, because
   * addresses are not verified.
   */
  async invite(session: Session, orgId: string, emailInput: string, role: Role, meta: RequestMeta) {
    const email = normaliseEmail(emailInput);
    const token = newToken();
    try {
      return await inOrganisation(this.#deps, session, orgId, 'members:manage', async (tx, member) => {
        if (!canManageRole(member, role)) throw roleNotAllowed(member, orgId, role);
        const existing = await tx.query('select 1 from organisation_members m join users u on u.id = m.user_id where m.org_id = $1 and u.email = $2', [orgId, email]);
        if (existing.rowCount) throw new AppError(409, 'ALREADY_A_MEMBER', 'This person is already a member.');
        await tx.query(
          'update organisation_invitations set revoked_at = now() where org_id = $1 and email = $2 and accepted_at is null and revoked_at is null and expires_at <= now()',
          [orgId, email],
        );
        const { rows } = await tx.query<{ id: string; expires_at: Date }>(
          `insert into organisation_invitations (org_id, email, role, token_hash, created_by, expires_at)
           values ($1, $2, $3, $4, $5, now() + make_interval(days => $6)) returning id, expires_at`,
          [orgId, email, role, hashToken(token), session.userId, INVITATION_DAYS],
        );
        const row = rows[0] as { id: string; expires_at: Date };
        await audit(tx, meta, { orgId, userId: session.userId, action: 'member.invited', targetType: 'invitation', targetId: row.id, detail: { email, role } });
        return { id: row.id, email, role, token, expiresAt: row.expires_at };
      });
    } catch (err) {
      if (violatedConstraint(err) === 'organisation_invitations_one_open') {
        throw new AppError(409, 'INVITATION_EXISTS', 'This address already has an open invitation. Revoke it first to send another.');
      }
      throw err;
    }
  }

  async revokeInvitation(session: Session, orgId: string, invitationId: string, meta: RequestMeta): Promise<void> {
    await inOrganisation(this.#deps, session, orgId, 'members:manage', async (tx) => {
      const { rowCount } = await tx.query('update organisation_invitations set revoked_at = now() where org_id = $1 and id = $2 and accepted_at is null and revoked_at is null', [
        orgId,
        invitationId,
      ]);
      if (!rowCount) throw notFound('Open invitation');
      await audit(tx, meta, { orgId, userId: session.userId, action: 'member.invitation_revoked', targetType: 'invitation', targetId: invitationId });
    });
  }

  async acceptInvitation(session: Session, token: string, meta: RequestMeta): Promise<{ organisationId: string; role: Role }> {
    const refused = () =>
      new AppError(404, 'INVITATION_NOT_VALID', 'This invitation is not valid for your account, or it has expired.', {
        type: 'access.invitation_refused',
        severity: 'warning',
        userId: session.userId,
      });
    return this.#deps.db.transaction({ userId: session.userId, auth: true }, async (tx) => {
      const { rows } = await tx.query<{ id: string; org_id: string; role: string; created_by: string }>(
        `update organisation_invitations set accepted_at = now(), accepted_by = $2
         where token_hash = $1 and email = $3 and accepted_at is null and revoked_at is null and expires_at > now()
         returning id, org_id, role, created_by`,
        [hashToken(token), session.userId, session.email],
      );
      const inv = rows[0];
      if (!inv || !isRole(inv.role)) throw refused();
      // From here on, act strictly within the inviting organisation.
      await setScope(tx, { userId: session.userId, orgId: inv.org_id });
      const { rowCount } = await tx.query('insert into organisation_members (org_id, user_id, role, added_by) values ($1, $2, $3, $4) on conflict do nothing', [
        inv.org_id,
        session.userId,
        inv.role,
        inv.created_by,
      ]);
      if (!rowCount) throw new AppError(409, 'ALREADY_A_MEMBER', 'You are already a member of this organisation.');
      await audit(tx, meta, {
        orgId: inv.org_id,
        userId: session.userId,
        action: 'member.joined',
        targetType: 'user',
        targetId: session.userId,
        detail: { role: inv.role, invitationId: inv.id },
      });
      return { organisationId: inv.org_id, role: inv.role };
    });
  }

  async changeRole(session: Session, orgId: string, userId: string, role: Role, meta: RequestMeta): Promise<void> {
    await this.#keepingAnOwner(() =>
      inOrganisation(this.#deps, session, orgId, 'members:manage', async (tx, member) => {
        const current = await this.#target(tx, member, orgId, userId);
        if (!canManageRole(member, role)) throw roleNotAllowed(member, orgId, role);
        if (current === role) return;
        await tx.query('update organisation_members set role = $3 where org_id = $1 and user_id = $2', [orgId, userId, role]);
        await this.#withdrawInvitations(tx, orgId, userId);
        await audit(tx, meta, { orgId, userId: session.userId, action: 'member.role_changed', targetType: 'user', targetId: userId, detail: { from: current, to: role } });
      }),
    );
  }

  async removeMember(session: Session, orgId: string, userId: string, meta: RequestMeta): Promise<void> {
    await this.#keepingAnOwner(() =>
      inOrganisation(this.#deps, session, orgId, 'members:manage', async (tx, member) => {
        const role = await this.#target(tx, member, orgId, userId);
        await tx.query('delete from organisation_members where org_id = $1 and user_id = $2', [orgId, userId]);
        await this.#withdrawInvitations(tx, orgId, userId);
        await audit(tx, meta, { orgId, userId: session.userId, action: 'member.removed', targetType: 'user', targetId: userId, detail: { role } });
      }),
    );
  }

  /** Lock and return the target's current role, if the actor may manage them. */
  async #target(tx: Tx, member: Member, orgId: string, userId: string): Promise<Role> {
    if (userId === member.userId) throw new AppError(409, 'CANNOT_CHANGE_SELF', 'Ask another owner or admin to change your own membership.');
    const { rows } = await tx.query<{ role: string }>('select role from organisation_members where org_id = $1 and user_id = $2 for update', [orgId, userId]);
    const role = rows[0]?.role;
    if (!role || !isRole(role)) throw notFound('Member');
    if (!canManageRole(member, role)) throw roleNotAllowed(member, orgId, role);
    return role;
  }

  /** Someone who lost authority must not leave usable invitations behind. */
  async #withdrawInvitations(tx: Tx, orgId: string, userId: string): Promise<void> {
    await tx.query('update organisation_invitations set revoked_at = now() where org_id = $1 and created_by = $2 and accepted_at is null and revoked_at is null', [orgId, userId]);
  }

  async #keepingAnOwner<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (violatedConstraint(err) === 'organisation_needs_owner') throw new AppError(409, 'LAST_OWNER', 'An organisation must keep at least one owner.');
      throw err;
    }
  }
}
