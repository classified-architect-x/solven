import type { Session } from './auth/service.js';
import { type AccessDeps, inOrganisation } from './organisations/access.js';

/** Counts of what needs attention, read live from the database. */
export async function organisationOverview(deps: AccessDeps, session: Session, orgId: string) {
  return inOrganisation(deps, session, orgId, 'org:read', async (tx) => {
    const { rows } = await tx.query<Record<string, number>>(
      `select (select count(*)::int from transactions where org_id = $1 and state = 'AWAITING_APPROVAL') as awaiting_approval,
              (select count(*)::int from transactions where org_id = $1 and state = 'UNDER_REVIEW') as under_review,
              (select count(*)::int from transactions where org_id = $1 and state = 'APPROVED') as ready_to_execute,
              (select count(*)::int from transactions where org_id = $1 and (state = 'OUTCOME_UNKNOWN' or (state = 'EXECUTING' and provider not like 'bitcoin-%'))) as unresolved,
              (select count(*)::int from transactions where org_id = $1 and state = 'EXECUTING' and provider like 'bitcoin-%') as in_wallet,
              (select count(*)::int from transactions where org_id = $1 and state = 'HELD') as on_hold,
              (select count(*)::int from transactions where org_id = $1 and state = 'SETTLED') as settled,
              (select count(*)::int from execution_freezes where org_id = $1 and lifted_at is null) as active_freezes,
              (select count(*)::int from invoices where org_id = $1 and status = 'disputed') as disputed_invoices,
              (select count(*)::int from invoices i left join transactions t on t.id = i.transaction_id
               where i.org_id = $1 and i.status <> 'cancelled' and i.due_on < current_date and t.state is distinct from 'SETTLED') as overdue_invoices,
              (select count(*)::int from purchase_orders where org_id = $1 and status = 'draft') as draft_orders,
              (select count(*)::int from organisation_members where org_id = $1) as members,
              (select count(*)::int from ledger_accounts where org_id = $1 and status = 'active') as accounts,
              (select count(*)::int from transfer_limits where org_id = $1) as limits`,
      [orgId],
    );
    const r = rows[0] as Record<string, number>;
    const n = (key: string) => r[key] ?? 0;
    return {
      awaitingApproval: n('awaiting_approval'),
      underReview: n('under_review'),
      readyToExecute: n('ready_to_execute'),
      unresolved: n('unresolved'),
      inWallet: n('in_wallet'),
      onHold: n('on_hold'),
      settled: n('settled'),
      activeFreezes: n('active_freezes'),
      disputedInvoices: n('disputed_invoices'),
      overdueInvoices: n('overdue_invoices'),
      draftOrders: n('draft_orders'),
      members: n('members'),
      accounts: n('accounts'),
      limitsSet: n('limits') > 0,
    };
  });
}

export async function securityEvents(deps: AccessDeps, session: Session, orgId: string) {
  return inOrganisation(deps, session, orgId, 'audit:read', async (tx) => {
    const { rows } = await tx.query<{ id: string; occurred_at: Date; severity: 'info' | 'warning' | 'critical'; type: string; who: string | null }>(
      `select e.id::text, e.occurred_at, e.severity, e.type, u.display_name as who from security_events e left join users u on u.id = e.user_id
       where e.org_id = $1 order by e.id desc limit 100`,
      [orgId],
    );
    return rows.map((r) => ({ id: r.id, at: r.occurred_at.toISOString(), severity: r.severity, type: r.type, who: r.who }));
  });
}
