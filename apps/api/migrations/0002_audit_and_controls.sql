-- Audit trail, security events, emergency controls and encrypted credentials.

-- Audit events ---------------------------------------------------------------
-- Append-only and hash-chained: one chain per organisation plus a 'platform'
-- chain for operator and account events. Changing, removing or reordering a row
-- breaks the chain. This makes tampering evident, not impossible: whoever
-- controls the owner role could rebuild a whole chain or cut off its end, so
-- export the latest hashes to separate storage if that threat matters to you.
create table audit_events (
  id bigint generated always as identity primary key,
  chain text not null,
  seq bigint not null,
  org_id uuid references organisations (id),
  occurred_at timestamptz not null,
  actor_type text not null check (actor_type in ('user', 'agent', 'system', 'operator')),
  actor_id text not null check (length(actor_id) between 1 and 200),
  action text not null check (action ~ '^[a-z_]+(\.[a-z_]+)+$'),
  target_type text check (length(target_type) <= 60),
  target_id text check (length(target_id) <= 200),
  detail jsonb not null default '{}'::jsonb check (jsonb_typeof(detail) = 'object'),
  request_id text check (length(request_id) <= 100),
  prev_hash bytea not null check (octet_length(prev_hash) = 32),
  hash bytea not null check (octet_length(hash) = 32),
  constraint audit_events_chain_seq unique (chain, seq)
);
create index audit_events_by_org on audit_events (org_id, id desc);

create function audit_event_hash(e audit_events) returns bytea language sql stable
  set search_path = public, pg_temp as $$
  select sha256(e.prev_hash || convert_to(jsonb_build_object(
    'chain', e.chain, 'seq', e.seq, 'org_id', e.org_id,
    'occurred_at', to_char(e.occurred_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'actor_type', e.actor_type, 'actor_id', e.actor_id, 'action', e.action,
    'target_type', e.target_type, 'target_id', e.target_id,
    'detail', e.detail, 'request_id', e.request_id
  )::text, 'UTF8'))
$$;

-- Runs with the owner's rights so it can always see the end of the chain. The
-- caller cannot choose the chain, sequence, time or hashes: they are set here.
create function audit_events_seal() returns trigger language plpgsql security definer
  set search_path = public, pg_temp as $$
declare last_row record;
begin
  new.chain := coalesce(new.org_id::text, 'platform');
  perform pg_advisory_xact_lock(hashtextextended('audit-chain:' || new.chain, 0));
  select seq, hash into last_row from audit_events where chain = new.chain order by seq desc limit 1;
  new.seq := coalesce(last_row.seq, 0) + 1;
  new.prev_hash := coalesce(last_row.hash, sha256(convert_to('solven-audit:' || new.chain, 'UTF8')));
  new.occurred_at := clock_timestamp();
  new.hash := audit_event_hash(new);
  return new;
end $$;
create trigger audit_events_seal before insert on audit_events
  for each row execute function audit_events_seal();

create function reject_change() returns trigger language plpgsql as $$
begin
  raise exception '% is append-only', tg_table_name using errcode = 'restrict_violation';
end $$;
create trigger audit_events_no_change before update or delete on audit_events
  for each row execute function reject_change();
create trigger audit_events_no_truncate before truncate on audit_events
  for each statement execute function reject_change();

-- Returns the first broken position in a chain, or no rows if it is intact.
create function audit_chain_first_break(target_chain text) returns table (broken_seq bigint, problem text)
  language sql stable set search_path = public, pg_temp as $$
  with ordered as (
    select e.seq, e.hash, e.prev_hash, audit_event_hash(e) as expected_hash,
           row_number() over (order by e.seq) as position,
           lag(e.hash) over (order by e.seq) as previous_hash
    from audit_events e where e.chain = target_chain
  )
  select seq, case
      when seq <> position then 'missing event'
      when hash <> expected_hash then 'content does not match its hash'
      else 'does not follow the previous event' end
  from ordered
  where seq <> position or hash <> expected_hash
     or prev_hash <> coalesce(previous_hash, sha256(convert_to('solven-audit:' || target_chain, 'UTF8')))
  order by seq limit 1
$$;
grant execute on function audit_event_hash(audit_events), audit_chain_first_break(text) to solven_app;

alter table audit_events enable row level security;
create policy audit_tenant_read on audit_events for select using (org_id = app_org_id());
create policy audit_tenant_write on audit_events for insert
  with check (org_id = app_org_id() or (org_id is null and actor_type = 'user' and app_auth_scope()));
grant select on audit_events to solven_app;
grant insert (org_id, actor_type, actor_id, action, target_type, target_id, detail, request_id)
  on audit_events to solven_app;

-- Security events --------------------------------------------------------------
-- High-volume signals such as failed sign-ins. Written outside the request's own
-- transaction so they survive when that transaction is rolled back.
create table security_events (
  id bigint generated always as identity primary key,
  occurred_at timestamptz not null default clock_timestamp(),
  severity text not null check (severity in ('info', 'warning', 'critical')),
  type text not null check (type ~ '^[a-z_]+(\.[a-z_]+)+$'),
  user_id uuid references users (id),
  org_id uuid references organisations (id),
  ip inet,
  request_id text check (length(request_id) <= 100),
  detail jsonb not null default '{}'::jsonb check (jsonb_typeof(detail) = 'object')
);
create index security_events_by_user on security_events (user_id, id desc);
create index security_events_by_org on security_events (org_id, id desc);
create trigger security_events_no_change before update on security_events
  for each row execute function reject_change();

alter table security_events enable row level security;
create policy security_events_write on security_events for insert with check (true);
create policy security_events_read on security_events for select
  using (user_id = app_user_id() or org_id = app_org_id());
grant select, insert on security_events to solven_app;

-- Emergency controls -------------------------------------------------------------
-- Platform switches change only through the operator command line, which uses the
-- owner role. The API can read them but has no privilege to alter them.
create table platform_controls (
  singleton boolean primary key default true check (singleton),
  global_freeze boolean not null default false,
  read_only boolean not null default false,
  reason text check (length(reason) <= 500),
  changed_by text not null,
  changed_at timestamptz not null default now()
);
insert into platform_controls (changed_by) values ('initial migration');
grant select on platform_controls to solven_app;

create table execution_freezes (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organisations (id),
  scope text not null check (scope in ('organisation', 'provider', 'account', 'agent')),
  target_id text check (length(target_id) between 1 and 200),
  reason text not null check (length(btrim(reason)) between 3 and 500),
  activated_by uuid not null references users (id),
  activated_at timestamptz not null default now(),
  lifted_by uuid references users (id),
  lifted_at timestamptz,
  lift_reason text check (length(btrim(lift_reason)) between 3 and 500),
  constraint freeze_target_matches_scope check ((scope = 'organisation') = (target_id is null)),
  constraint freeze_lift_complete check (
    (lifted_at is null and lifted_by is null and lift_reason is null)
    or (lifted_at is not null and lifted_by is not null and lift_reason is not null))
);
create unique index execution_freezes_one_active
  on execution_freezes (org_id, scope, coalesce(target_id, '')) where lifted_at is null;
create index execution_freezes_by_org on execution_freezes (org_id, activated_at desc);
create index execution_freezes_activated_by on execution_freezes (activated_by);
create index execution_freezes_lifted_by on execution_freezes (lifted_by);

alter table execution_freezes enable row level security;
create policy freezes_read on execution_freezes for select using (org_id = app_org_id());
create policy freezes_create on execution_freezes for insert with check (org_id = app_org_id() and lifted_at is null);
create policy freezes_lift on execution_freezes for update
  using (org_id = app_org_id() and lifted_at is null) with check (org_id = app_org_id());
grant select, insert on execution_freezes to solven_app;
grant update (lifted_by, lifted_at, lift_reason) on execution_freezes to solven_app;

-- Encrypted credentials --------------------------------------------------------------
-- Holds ciphertext only. Keys live in a separate keyring outside the database.
-- Revoking a credential erases its ciphertext.
create table encrypted_credentials (
  id uuid primary key,
  org_id uuid not null references organisations (id),
  kind text not null check (kind in ('ai_provider', 'financial_provider')),
  provider text not null check (provider ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  label text not null check (length(btrim(label)) between 1 and 100),
  envelope text,
  key_id text,
  hint text not null check (length(hint) <= 8),
  created_by uuid not null references users (id),
  created_at timestamptz not null default now(),
  rotated_at timestamptz,
  revoked_at timestamptz,
  constraint credential_erased_when_revoked check (
    (revoked_at is null and envelope is not null and key_id is not null)
    or (revoked_at is not null and envelope is null and key_id is null))
);
create unique index encrypted_credentials_active_label
  on encrypted_credentials (org_id, kind, provider, label) where revoked_at is null;
create index encrypted_credentials_created_by on encrypted_credentials (created_by);

alter table encrypted_credentials enable row level security;
create policy credentials_tenant on encrypted_credentials
  using (org_id = app_org_id()) with check (org_id = app_org_id());
grant select, insert on encrypted_credentials to solven_app;
grant update (envelope, key_id, hint, rotated_at, revoked_at) on encrypted_credentials to solven_app;
