-- Following open payments without anyone asking, and alerts that reach people.

-- SOLVEN as an author -----------------------------------------------------------------
-- No person (null) means SOLVEN itself. It may write down an outcome that a provider
-- confirmed, with the ledger entry that goes with it, and nothing else. It can never
-- propose, review, approve, cancel or start a payment.
alter table transaction_events alter column actor_id drop not null;
alter table transaction_events add constraint automatic_steps_are_outcomes check (actor_id is not null or to_state in ('SETTLED', 'FAILED'));
alter table journal_entries alter column posted_by drop not null;
alter table journal_entries add constraint automatic_entries_are_payments check (posted_by is not null or kind = 'payment');

-- What following up needs to remember ----------------------------------------------------
alter table transactions
  add column next_check_at timestamptz not null default now(),
  add column last_checked_at timestamptz,
  add column last_answer text check (length(last_answer) <= 500),
  -- First time the provider or network was known to have the payment.
  add column accepted_at timestamptz,
  add column check_failing_since timestamptz;
create index transactions_to_follow on transactions (next_check_at) where kind = 'external_payment' and state in ('EXECUTING', 'OUTCOME_UNKNOWN');
grant update (next_check_at, last_checked_at, last_answer, accepted_at, check_failing_since) on transactions to solven_app;

alter table bitcoin_wallets add column next_refresh_at timestamptz not null default now();
create index bitcoin_wallets_to_refresh on bitcoin_wallets (next_refresh_at) where status = 'active';
grant update (next_refresh_at) on bitcoin_wallets to solven_app;

-- A finished payment also makes the wallet's last reading out of date.
create or replace function bitcoin_payment_close() returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if new.state in ('SETTLED', 'FAILED') and new.state <> old.state then
    update bitcoin_payments set closed_at = now() where transaction_id = new.id and closed_at is null;
    update bitcoin_payment_coins set reserved = false where transaction_id = new.id and reserved;
    update bitcoin_wallets w set next_refresh_at = now() from bitcoin_payments p where p.transaction_id = new.id and w.id = p.wallet_id;
  end if;
  return null;
end $$;

-- Claiming work ------------------------------------------------------------------------
-- The API's role cannot see across organisations. These functions give it only the
-- identifiers of what is due, and reserve them for a while, so that several copies of
-- SOLVEN never do the same work and a copy that stops leaves nothing behind.
create function tracking_claim_payments(how_many integer) returns table (org_id uuid, transaction_id uuid)
  language sql security definer set search_path = public, pg_temp as $$
  update transactions t set next_check_at = now() + interval '5 minutes'
  from (select x.id from transactions x join organisations o on o.id = x.org_id and o.status = 'active'
        where x.kind = 'external_payment' and x.state in ('EXECUTING', 'OUTCOME_UNKNOWN') and x.next_check_at <= now()
        order by x.next_check_at limit least(how_many, 100) for update of x skip locked) due
  where t.id = due.id returning t.org_id, t.id
$$;
create function tracking_claim_wallets(how_many integer, networks text[]) returns table (org_id uuid, wallet_id uuid)
  language sql security definer set search_path = public, pg_temp as $$
  update bitcoin_wallets w set next_refresh_at = now() + interval '30 minutes'
  from (select x.id from bitcoin_wallets x join organisations o on o.id = x.org_id and o.status = 'active'
        where x.status = 'active' and x.network = any(networks) and x.next_refresh_at <= now()
        order by x.next_refresh_at limit least(how_many, 100) for update of x skip locked) due
  where w.id = due.id returning w.org_id, w.id
$$;

-- When the worker last finished, so that silence can be told from calm.
create table tracker_status (
  singleton boolean primary key default true check (singleton),
  last_run_at timestamptz,
  -- Messages to the outside address are not arriving since this time.
  sending_failed_since timestamptz
);
insert into tracker_status default values;
grant select, update (last_run_at, sending_failed_since) on tracker_status to solven_app;

-- Alerts ---------------------------------------------------------------------------------
-- "stays": describes something that is still so. It opens and closes by itself and
-- cannot be dismissed, only solved. The others are news, and go when someone has seen them.
create table alert_kinds (
  kind text primary key,
  severity text not null check (severity in ('info', 'warning', 'critical')),
  audience text not null,
  stays boolean not null
);
insert into alert_kinds values
  ('payment_confirmed', 'info', 'transactions:read', false),
  ('payment_failed', 'warning', 'transactions:read', false),
  ('payment_outcome_unknown', 'critical', 'transactions:read', true),
  ('payment_not_recorded', 'critical', 'transactions:read', true),
  ('payment_slow', 'warning', 'transactions:read', true),
  ('payment_unreachable', 'warning', 'transactions:read', true),
  ('payment_waiting', 'info', 'transactions:read', true),
  ('wallet_differs', 'info', 'ledger:read', true),
  ('security_event', 'critical', 'audit:read', false);
grant select on alert_kinds to solven_app;

create table alerts (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organisations (id),
  kind text not null references alert_kinds (kind),
  subject_id text not null check (length(subject_id) between 1 and 200),
  detail jsonb not null default '{}'::jsonb check (jsonb_typeof(detail) = 'object'),
  opened_at timestamptz not null default now(),
  closed_at timestamptz,
  closed_by uuid references users (id), -- nobody: it solved itself
  send_after timestamptz not null default now(),
  sent_at timestamptz,
  check (closed_by is null or closed_at is not null)
);
create unique index alerts_one_open on alerts (org_id, kind, subject_id) where closed_at is null;
create index alerts_by_subject on alerts (org_id, kind, subject_id, closed_at);
create index alerts_unsent on alerts (send_after) where sent_at is null and closed_at is null;
create index alerts_closed_by on alerts (closed_by);
alter table alerts enable row level security;
create policy alerts_tenant on alerts using (org_id = app_org_id()) with check (org_id = app_org_id());
grant select on alerts to solven_app;
grant insert (org_id, kind, subject_id, detail) on alerts to solven_app;
grant update (closed_at, closed_by) on alerts to solven_app;

create function alert_guard() returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if old.closed_at is not null and (new.closed_at is distinct from old.closed_at or new.closed_by is distinct from old.closed_by) then
    raise exception 'a closed alert stays closed' using errcode = 'restrict_violation';
  end if;
  if new.closed_by is not null and old.closed_by is null and (select stays from alert_kinds where kind = new.kind) then
    raise exception 'this alert closes when its cause is gone' using errcode = 'check_violation', constraint = 'alert_not_dismissible';
  end if;
  return new;
end $$;
create trigger alert_guard before update on alerts for each row execute function alert_guard();
create trigger alerts_no_delete before delete on alerts for each row execute function reject_change();
create index security_events_critical on security_events (occurred_at) where severity = 'critical';

-- Everything that is so right now and should have an open alert. Only facts: the words
-- people read are written by the application. It spans organisations, so the API's role
-- may not read it.
create view alert_conditions as
  select org_id, 'payment_outcome_unknown'::text as kind, id::text as subject_id from transactions where state = 'OUTCOME_UNKNOWN'
  union all
  select t.org_id, 'payment_slow', t.id::text from transactions t left join bitcoin_payments b on b.transaction_id = t.id
    where t.state = 'EXECUTING' and t.kind = 'external_payment'
      and case when b.transaction_id is not null then least(t.accepted_at, b.broadcast_at) < now() - interval '6 hours'
               else t.executed_at < now() - interval '1 day' end
  union all
  select org_id, 'payment_unreachable', id::text from transactions
    where state in ('EXECUTING', 'OUTCOME_UNKNOWN') and check_failing_since < now() - interval '30 minutes'
  union all
  select org_id, 'payment_waiting', id::text from transactions
    where state in ('HELD', 'UNDER_REVIEW', 'AWAITING_APPROVAL', 'APPROVED') and created_at < now() - interval '1 day'
  union all
  select t.org_id, 'payment_waiting', t.id::text from transactions t join bitcoin_payments b on b.transaction_id = t.id
    where t.state = 'EXECUTING' and t.accepted_at is null and b.broadcast_at is null and b.withdrawn_at is null and b.prepared_at < now() - interval '1 day'
  union all
  select w.org_id, 'wallet_differs', w.id::text from bitcoin_wallets w
    where w.status = 'active' and w.confirmed + w.pending <> account_balance(w.ledger_account_id)
      and not exists (select 1 from bitcoin_payments p where p.wallet_id = w.id and (p.closed_at is null or p.closed_at >= w.refreshed_at))
  union all
  select a.org_id, a.kind, a.subject_id from alerts a join transactions t on t.id::text = a.subject_id
    where a.kind = 'payment_not_recorded' and a.closed_at is null and t.state in ('EXECUTING', 'OUTCOME_UNKNOWN');

create function alerts_sweep() returns void language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if not pg_try_advisory_xact_lock(hashtextextended('alerts-sweep', 0)) then return; end if;
  update alerts a set closed_at = now() from alert_kinds k
    where a.kind = k.kind and k.stays and a.closed_at is null
      and not exists (select 1 from alert_conditions w where w.org_id = a.org_id and w.kind = a.kind and w.subject_id = a.subject_id);
  insert into alerts (org_id, kind, subject_id) select org_id, kind, subject_id from alert_conditions
    on conflict (org_id, kind, subject_id) where closed_at is null do nothing;

  -- Critical security events, once per cause until someone has seen it. Events about a
  -- person's own account concern every organisation that person belongs to.
  insert into alerts (org_id, kind, subject_id, detail)
    select e.org, 'security_event', e.type || ':' || coalesce(e.user_id::text, '-'), jsonb_build_object('type', e.type, 'userId', e.user_id)
    from (select s.type, s.user_id, coalesce(s.org_id, m.org_id) as org, max(s.occurred_at) as latest
          from security_events s left join organisation_members m on s.org_id is null and m.user_id = s.user_id
          where s.severity = 'critical' and s.occurred_at > now() - interval '7 days'
          group by 1, 2, 3) e
    where e.org is not null and not exists (
      select 1 from alerts a where a.org_id = e.org and a.kind = 'security_event' and a.subject_id = e.type || ':' || coalesce(e.user_id::text, '-')
        and (a.closed_at is null or a.closed_at >= e.latest))
    on conflict (org_id, kind, subject_id) where closed_at is null do nothing;
end $$;

-- Sending outside SOLVEN: only how many and how serious, never what they say.
create function alerts_claim_unsent() returns table (id uuid, severity text)
  language sql security definer set search_path = public, pg_temp as $$
  update alerts a set send_after = now() + interval '5 minutes' from alert_kinds k
  where k.kind = a.kind and a.id in (
    select x.id from alerts x join alert_kinds y on y.kind = x.kind
    where x.sent_at is null and x.closed_at is null and x.send_after <= now() and y.severity <> 'info'
    order by x.opened_at limit 500 for update of x skip locked)
  returning a.id, k.severity
$$;
create function alerts_mark_sent(ids uuid[]) returns void language sql security definer set search_path = public, pg_temp as $$
  update alerts set sent_at = now() where id = any(ids) and sent_at is null
$$;

revoke all on function tracking_claim_payments(integer), tracking_claim_wallets(integer, text[]), alerts_sweep(), alerts_claim_unsent(), alerts_mark_sent(uuid[]) from public;
grant execute on function tracking_claim_payments(integer), tracking_claim_wallets(integer, text[]), alerts_sweep(), alerts_claim_unsent(), alerts_mark_sent(uuid[]) to solven_app;
