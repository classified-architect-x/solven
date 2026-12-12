import type { Session } from './auth/service.js';
import { type AccessDeps, inOrganisation } from './organisations/access.js';

interface Row {
  seq: string;
  occurred_at: Date;
  actor_type: string;
  actor_id: string;
  action: string;
  target_type: string | null;
  target_id: string | null;
  detail: Record<string, unknown>;
  request_id: string | null;
  hash: string;
}

/** Newest first. Pass the returned `nextBefore` to read the next page. */
export async function readAuditTrail(deps: AccessDeps, session: Session, orgId: string, page: { before?: number | undefined; limit: number }) {
  return inOrganisation(deps, session, orgId, 'audit:read', async (tx) => {
    const { rows } = await tx.query<Row>(
      `select seq, occurred_at, actor_type, actor_id, action, target_type, target_id, detail, request_id, encode(hash, 'hex') as hash
       from audit_events where chain = $1 and ($2::bigint is null or seq < $2) order by seq desc limit $3`,
      [orgId, page.before ?? null, page.limit],
    );
    const events = rows.map((r) => ({
      seq: Number(r.seq),
      occurredAt: r.occurred_at,
      actorType: r.actor_type,
      actorId: r.actor_id,
      action: r.action,
      targetType: r.target_type,
      targetId: r.target_id,
      detail: r.detail,
      requestId: r.request_id,
      hash: r.hash,
    }));
    const last = events.at(-1);
    return { events, nextBefore: last && events.length === page.limit && last.seq > 1 ? last.seq : null };
  });
}

export async function verifyAuditTrail(deps: AccessDeps, session: Session, orgId: string) {
  return inOrganisation(deps, session, orgId, 'audit:read', async (tx) => {
    const count = await tx.query<{ n: string }>('select count(*) as n from audit_events where chain = $1', [orgId]);
    const { rows } = await tx.query<{ broken_seq: string; problem: string }>('select broken_seq, problem from audit_chain_first_break($1)', [orgId]);
    const broken = rows[0];
    return {
      intact: !broken,
      events: Number(count.rows[0]?.n ?? 0),
      firstProblem: broken ? { seq: Number(broken.broken_seq), problem: broken.problem } : null,
    };
  });
}
