-- Identity, organisations and tenant isolation.
--
-- The runtime role (solven_app) does not own these tables, so row-level
-- security always applies to it. Each request sets app.user_id and app.org_id
-- for the length of one database transaction; with neither set, no tenant rows
-- are visible. Sign-in needs to look people up before anyone is known, so that
-- code path sets app.auth_scope and nothing else does.

alter default privileges revoke execute on functions from public;

create function app_org_id() returns uuid language sql stable
  as $$ select nullif(current_setting('app.org_id', true), '')::uuid $$;
create function app_user_id() returns uuid language sql stable
  as $$ select nullif(current_setting('app.user_id', true), '')::uuid $$;
create function app_auth_scope() returns boolean language sql stable
  as $$ select coalesce(current_setting('app.auth_scope', true), '') = 'on' $$;
grant execute on function app_org_id(), app_user_id(), app_auth_scope() to solven_app;

create table users (
  id uuid primary key default gen_random_uuid(),
  email text not null,
  display_name text not null check (length(display_name) between 1 and 100),
  password_hash text not null check (password_hash like '$argon2id$%'),
  status text not null default 'active' check (status in ('active', 'disabled')),
  failed_attempts integer not null default 0 check (failed_attempts >= 0),
  locked_until timestamptz,
  password_changed_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  constraint users_email_key unique (email),
  constraint users_email_normalised check (email = lower(btrim(email)) and length(email) between 3 and 254)
);

create table sessions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users (id),
  -- Only the SHA-256 of the token is stored; the token itself is never kept.
  token_hash bytea not null check (octet_length(token_hash) = 32),
  mfa_pending boolean not null default false,
  mfa_verified_at timestamptz,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  expires_at timestamptz not null,
  revoked_at timestamptz,
  revoked_reason text,
  ip inet,
  user_agent text check (length(user_agent) <= 300),
  constraint sessions_token_hash_key unique (token_hash),
  constraint sessions_expiry_after_creation check (expires_at > created_at),
  constraint sessions_revocation_complete check ((revoked_at is null) = (revoked_reason is null))
);
create index sessions_active_by_user on sessions (user_id) where revoked_at is null;

create table user_totp (
  user_id uuid primary key references users (id),
  secret_envelope text not null,
  confirmed_at timestamptz,
  -- Highest time step already accepted; stops a code being used twice.
  last_used_step bigint,
  created_at timestamptz not null default now()
);

create table recovery_codes (
  user_id uuid not null references users (id),
  code_hash bytea not null check (octet_length(code_hash) = 32),
  used_at timestamptz,
  created_at timestamptz not null default now(),
  primary key (user_id, code_hash)
);

create table organisations (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(btrim(name)) between 1 and 120),
  status text not null default 'active' check (status in ('active', 'suspended')),
  created_by uuid not null references users (id),
  created_at timestamptz not null default now()
);
create index organisations_created_by on organisations (created_by);

-- The role list mirrors ROLES in packages/core/src/permissions.ts. What each
-- role may do is defined there, in reviewed code; a test keeps the two in step.
create table organisation_members (
  org_id uuid not null references organisations (id),
  user_id uuid not null references users (id),
  role text not null
    constraint organisation_members_role_check
    check (role in ('owner', 'admin', 'treasurer', 'approver', 'operator', 'auditor', 'viewer')),
  added_by uuid not null references users (id),
  created_at timestamptz not null default now(),
  primary key (org_id, user_id)
);
create index organisation_members_by_user on organisation_members (user_id);
create index organisation_members_added_by on organisation_members (added_by);

create table organisation_invitations (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organisations (id),
  email text not null check (email = lower(btrim(email)) and length(email) between 3 and 254),
  role text not null
    constraint organisation_invitations_role_check
    check (role in ('owner', 'admin', 'treasurer', 'approver', 'operator', 'auditor', 'viewer')),
  token_hash bytea not null unique check (octet_length(token_hash) = 32),
  created_by uuid not null references users (id),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  accepted_at timestamptz,
  accepted_by uuid references users (id),
  revoked_at timestamptz,
  constraint invitation_single_outcome check (accepted_at is null or revoked_at is null),
  constraint invitation_acceptance_complete check ((accepted_at is null) = (accepted_by is null))
);
create unique index organisation_invitations_one_open
  on organisation_invitations (org_id, email) where accepted_at is null and revoked_at is null;
create index organisation_invitations_created_by on organisation_invitations (created_by);
create index organisation_invitations_accepted_by on organisation_invitations (accepted_by);

-- An organisation must always keep at least one owner. The check is deferred so
-- that ownership can be handed over inside one transaction, and it takes a
-- per-organisation lock so that two owners leaving at once cannot both succeed.
create function enforce_organisation_owner() returns trigger language plpgsql
  set search_path = public, pg_temp as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('organisation-owner:' || old.org_id::text, 0));
  if not exists (select 1 from organisation_members where org_id = old.org_id and role = 'owner') then
    raise exception 'organisation must keep at least one owner'
      using errcode = 'check_violation', constraint = 'organisation_needs_owner';
  end if;
  return null;
end $$;

create constraint trigger organisation_needs_owner
  after update or delete on organisation_members
  deferrable initially deferred
  for each row when (old.role = 'owner') execute function enforce_organisation_owner();

alter table users enable row level security;
alter table sessions enable row level security;
alter table user_totp enable row level security;
alter table recovery_codes enable row level security;
alter table organisations enable row level security;
alter table organisation_members enable row level security;
alter table organisation_invitations enable row level security;

create policy users_auth on users using (app_auth_scope()) with check (app_auth_scope());
create policy users_self on users for select using (id = app_user_id());
create policy users_same_org on users for select using (
  exists (select 1 from organisation_members m where m.user_id = users.id and m.org_id = app_org_id())
);
create policy sessions_auth on sessions using (app_auth_scope()) with check (app_auth_scope());
create policy user_totp_auth on user_totp using (app_auth_scope()) with check (app_auth_scope());
create policy recovery_codes_auth on recovery_codes using (app_auth_scope()) with check (app_auth_scope());

create policy organisations_tenant on organisations
  using (id = app_org_id()) with check (id = app_org_id());
create policy organisations_member on organisations for select using (
  exists (select 1 from organisation_members m where m.org_id = organisations.id and m.user_id = app_user_id())
);
create policy members_tenant on organisation_members
  using (org_id = app_org_id()) with check (org_id = app_org_id());
create policy members_self on organisation_members for select using (user_id = app_user_id());
create policy invitations_tenant on organisation_invitations
  using (org_id = app_org_id()) with check (org_id = app_org_id());
create policy invitations_accept on organisation_invitations
  using (app_auth_scope()) with check (app_auth_scope());

grant usage on schema public to solven_app;
grant select, insert on users to solven_app;
grant update (display_name, password_hash, password_changed_at, failed_attempts, locked_until) on users to solven_app;
grant select, insert on sessions to solven_app;
grant update (last_seen_at, revoked_at, revoked_reason) on sessions to solven_app;
grant select, insert, delete on user_totp to solven_app;
grant update (secret_envelope, confirmed_at, last_used_step, created_at) on user_totp to solven_app;
grant select, insert, delete on recovery_codes to solven_app;
grant update (used_at) on recovery_codes to solven_app;
grant select, insert on organisations to solven_app;
grant update (name) on organisations to solven_app;
grant select, insert, delete on organisation_members to solven_app;
grant update (role) on organisation_members to solven_app;
grant select, insert on organisation_invitations to solven_app;
grant update (accepted_at, accepted_by, revoked_at) on organisation_invitations to solven_app;
