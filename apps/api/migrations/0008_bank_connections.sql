-- Reading accounts directly from a bank. SOLVEN can only read: nothing here, and nothing in
-- the code that talks to a bank, can move money.

-- What SOLVEN fetched by itself has no person as its author. Only what came from a bank, and
-- only matches that leave no doubt.
alter table statements drop constraint statements_format_check;
alter table statements add constraint statements_format_check check (format in ('csv', 'ofx', 'camt.053', 'mt940', 'bank'));
alter table statements alter column imported_by drop not null;
alter table statements add constraint automatic_imports_come_from_a_bank check (imported_by is not null or format = 'bank');
alter table statement_matches alter column matched_by drop not null;
alter table statement_matches add constraint automatic_matches_are_certain check (matched_by is not null or how = 'automatic');

-- One set of keys at one bank ------------------------------------------------------------------
alter table encrypted_credentials add constraint encrypted_credentials_org_id_id_key unique (org_id, id);
create table bank_connections (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organisations (id),
  bank text not null check (bank ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
  -- Connecting to a real bank account takes a new, reviewed migration as well as new code.
  mode text not null default 'sandbox' check (mode = 'sandbox'),
  name text not null check (length(btrim(name)) between 1 and 100),
  credential_id uuid not null,
  -- The bank says that these keys would also allow payments. SOLVEN never uses that.
  can_pay boolean not null,
  status text not null default 'active' check (status in ('active', 'ended')),
  created_by uuid not null references users (id),
  created_at timestamptz not null default now(),
  ended_at timestamptz,
  unique (org_id, id),
  foreign key (org_id, credential_id) references encrypted_credentials (org_id, id),
  check ((status = 'ended') = (ended_at is not null))
);
create unique index bank_connections_one_name on bank_connections (org_id, name) where status = 'active';
create index bank_connections_credential on bank_connections (credential_id);
create index bank_connections_created_by on bank_connections (created_by);

-- Which account at the bank belongs to which ledger account --------------------------------------
create table bank_feeds (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  connection_id uuid not null,
  ledger_account_id uuid not null,
  -- A test bank's made-up money is kept in a test currency, so it can never mix with real money.
  currency text not null check (currency ~ '^T[A-Z]{3}$'),
  bank_account_id text not null check (length(bank_account_id) between 1 and 100),
  bank_account_name text not null check (length(bank_account_name) between 1 and 200),
  starts_on date not null,
  status text not null default 'active' check (status in ('active', 'ended')),
  next_read_at timestamptz not null default now(),
  last_read_at timestamptz,
  failing_since timestamptz,
  -- What went wrong last time, or what the bank left out, for people to read.
  note text check (length(note) <= 500),
  -- Reading stopped, because a person has to decide something.
  stopped_at timestamptz,
  created_by uuid not null references users (id),
  created_at timestamptz not null default now(),
  foreign key (org_id, connection_id) references bank_connections (org_id, id),
  foreign key (org_id, ledger_account_id, currency) references ledger_accounts (org_id, id, currency)
);
create unique index bank_feeds_one_per_ledger_account on bank_feeds (ledger_account_id) where status = 'active';
create unique index bank_feeds_one_per_bank_account on bank_feeds (connection_id, bank_account_id) where status = 'active';
create index bank_feeds_due on bank_feeds (next_read_at) where status = 'active' and stopped_at is null;
create index bank_feeds_by_connection on bank_feeds (org_id, connection_id);
create index bank_feeds_created_by on bank_feeds (created_by);

-- As for payments and wallets: hand out only identifiers, and reserve them for a while.
create function bank_feeds_claim(how_many integer) returns table (org_id uuid, feed_id uuid)
  language sql security definer set search_path = public, pg_temp as $$
  update bank_feeds f set next_read_at = now() + interval '1 hour'
  from (select x.id from bank_feeds x
        join organisations o on o.id = x.org_id and o.status = 'active'
        join bank_connections c on c.id = x.connection_id and c.status = 'active'
        where x.status = 'active' and x.stopped_at is null and x.next_read_at <= now()
        order by x.next_read_at limit least(how_many, 100) for update of x skip locked) due
  where f.id = due.id returning f.org_id, f.id
$$;

insert into alert_kinds values
  ('bank_feed_stopped', 'warning', 'ledger:read', true),
  ('bank_feed_failing', 'warning', 'ledger:read', true);

-- The conditions so far are kept as they were, and these are added to them.
alter view alert_conditions rename to alert_conditions_before_banks;
create view alert_conditions as
  select org_id, kind, subject_id from alert_conditions_before_banks
  union all
  select org_id, 'bank_feed_stopped', id::text from bank_feeds where status = 'active' and stopped_at is not null
  union all
  select org_id, 'bank_feed_failing', id::text from bank_feeds
    where status = 'active' and stopped_at is null and failing_since < now() - interval '6 hours';

do $$
declare t text;
begin
  foreach t in array array['bank_connections', 'bank_feeds'] loop
    execute format('alter table %I enable row level security', t);
    execute format('create policy %I on %I using (org_id = app_org_id()) with check (org_id = app_org_id())', t || '_tenant', t);
    execute format('grant select on %I to solven_app', t);
    execute format('create trigger %I before delete on %I for each row execute function reject_change()', t || '_no_delete', t);
  end loop;
end $$;
grant insert (id, org_id, bank, name, credential_id, can_pay, created_by), update (can_pay, status, ended_at) on bank_connections to solven_app;
grant insert (id, org_id, connection_id, ledger_account_id, currency, bank_account_id, bank_account_name, starts_on, created_by),
  update (status, next_read_at, last_read_at, failing_since, note, stopped_at) on bank_feeds to solven_app;
revoke all on function bank_feeds_claim(integer) from public;
grant execute on function bank_feeds_claim(integer) to solven_app;
