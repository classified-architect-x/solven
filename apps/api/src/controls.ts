import { audit, type RequestMeta } from './audit.js';
import type { Session } from './auth/service.js';
import { type Database, type Tx, violatedConstraint } from './db.js';
import { AppError, notFound } from './errors.js';
import { type AccessDeps, inOrganisation } from './organisations/access.js';

export type FreezeScope = 'organisation' | 'provider' | 'account' | 'agent';

export interface PlatformControls {
  readonly globalFreeze: boolean;
  readonly readOnly: boolean;
}

export async function readPlatform(tx: Tx): Promise<PlatformControls> {
  const { rows } = await tx.query<{ global_freeze: boolean; read_only: boolean }>('select global_freeze, read_only from platform_controls');
  const row = rows[0];
  // A missing row means the state is unknown, which must never read as "all clear".
  if (!row) throw new Error('Platform controls are missing from the database.');
  return { globalFreeze: row.global_freeze, readOnly: row.read_only };
}

export function platformControls(db: Database): Promise<PlatformControls> {
  return db.transaction({}, readPlatform);
}

export class ControlService {
  readonly #deps: AccessDeps;

  constructor(deps: AccessDeps) {
    this.#deps = deps;
  }

  async status(session: Session, orgId: string) {
    return inOrganisation(this.#deps, session, orgId, 'controls:read', async (tx) => {
      const platform = await readPlatform(tx);
      const { rows } = await tx.query<{ id: string; scope: FreezeScope; target_id: string | null; reason: string; activated_by: string; activated_at: Date }>(
        `select id, scope, target_id, reason, activated_by, activated_at from execution_freezes
         where org_id = $1 and lifted_at is null order by activated_at desc`,
        [orgId],
      );
      const freezes = rows.map((r) => ({ id: r.id, scope: r.scope, targetId: r.target_id, reason: r.reason, activatedBy: r.activated_by, activatedAt: r.activated_at }));
      const organisationFrozen = freezes.some((f) => f.scope === 'organisation');
      return { platform, organisationFrozen, executionBlocked: platform.globalFreeze || platform.readOnly || organisationFrozen, freezes };
    });
  }

  /** Stopping is deliberately easy: no second factor, and allowed in read-only mode. */
  async freeze(session: Session, orgId: string, input: { scope: FreezeScope; targetId?: string | undefined; reason: string }, meta: RequestMeta): Promise<{ id: string }> {
    try {
      return await inOrganisation(this.#deps, session, orgId, 'controls:freeze', async (tx) => {
        const { rows } = await tx.query<{ id: string }>('insert into execution_freezes (org_id, scope, target_id, reason, activated_by) values ($1, $2, $3, $4, $5) returning id', [
          orgId,
          input.scope,
          input.targetId ?? null,
          input.reason.trim(),
          session.userId,
        ]);
        const { id } = rows[0] as { id: string };
        await audit(tx, meta, {
          orgId,
          userId: session.userId,
          action: 'controls.frozen',
          targetType: input.scope,
          targetId: input.targetId ?? orgId,
          detail: { freezeId: id, reason: input.reason.trim() },
        });
        return { id };
      });
    } catch (err) {
      if (violatedConstraint(err) === 'execution_freezes_one_active') throw new AppError(409, 'ALREADY_FROZEN', 'This is already frozen.');
      throw err;
    }
  }

  async lift(session: Session, orgId: string, freezeId: string, reason: string, meta: RequestMeta): Promise<void> {
    await inOrganisation(this.#deps, session, orgId, 'controls:unfreeze', async (tx) => {
      const { rows } = await tx.query<{ scope: FreezeScope; target_id: string | null }>(
        `update execution_freezes set lifted_at = now(), lifted_by = $3, lift_reason = $4
         where org_id = $1 and id = $2 and lifted_at is null returning scope, target_id`,
        [orgId, freezeId, session.userId, reason.trim()],
      );
      const row = rows[0];
      if (!row) throw notFound('Active freeze');
      await audit(tx, meta, {
        orgId,
        userId: session.userId,
        action: 'controls.unfrozen',
        targetType: row.scope,
        targetId: row.target_id ?? orgId,
        detail: { freezeId, reason: reason.trim() },
      });
    });
  }
}
