-- Double-entry ledger, transactions, approvals and payment limits.
--
-- Amounts are whole minor units in numeric(78,0). The rules that protect money
-- are enforced here as well as in the application: entries balance and never
-- change, accounts cannot be overdrawn, states follow the allowed paths, and
-- nobody approves what they started.

-- Accounts ----------------------------------------------------------------------
create table ledger_accounts (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organisations (id),
  code text not null check (code ~ '^[A-Z0-9][A-Z0-9-]{0,29}$'),
  name text not null check (length(btrim(name)) between 1 and 100),
  type text not null check (type in ('ASSET', 'LIABILITY', 'EQUITY', 'REVENUE', 'EXPENSE')),
  currency text not null check (currency ~ '^[A-Z]{3,5}$'),
  status text not null default 'active' check (status in ('active', 'closed')),
  created_by uuid not null references users (id),
  created_at timestamptz not null default now(),
  unique (org_id, code),
  unique (org_id, id),
  unique (org_id, id, currency)
);
create index ledger_accounts_created_by on ledger_accounts (created_by);

-- Running totals, written only by the trigger below.
create table account_balances (
  account_id uuid primary key,
  org_id uuid not null,
  debits numeric(78, 0) not null default 0 check (debits >= 0),
  credits numeric(78, 0) not null default 0 check (credits >= 0),
  foreign key (org_id, account_id) references ledger_accounts (org_id, id)
);
create index account_balances_by_org on account_balances (org_id);

-- Limits: each change adds a version. No limits means no transactions. -----------
create table transfer_limits (
  org_id uuid not null references organisations (id),
  currency text not null check (currency ~ '^[A-Z]{3,5}$'),
  version integer not null check (version > 0),
  per_transaction_max numeric(78, 0) not null check (per_transaction_max >= 0),
  daily_max numeric(78, 0) not null check (daily_max >= 0),
  auto_approve_max numeric(78, 0) not null check (auto_approve_max >= 0),
  dual_approval_min numeric(78, 0) not null check (dual_approval_min > 0),
  set_by uuid not null references users (id),
  set_at timestamptz not null default now(),
  primary key (org_id, currency, version),
  check (auto_approve_max < dual_approval_min)
);
create index transfer_limits_set_by on transfer_limits (set_by);

-- People and companies we pay. Account details are encrypted. --------------------
create table beneficiaries (
  id uuid primary key,
  org_id uuid not null references organisations (id),
  name text not null check (length(btrim(name)) between 1 and 140),
  country text not null check (country ~ '^[A-Z]{2}$'),
  currency text not null check (currency ~ '^[A-Z]{3,5}$'),
  details_envelope text not null,
  key_id text not null,
  account_hint text not null check (length(account_hint) <= 8),
  status text not null default 'active' check (status in ('active', 'disabled')),
  created_by uuid not null references users (id),
  created_at timestamptz not null default now(),
  details_changed_at timestamptz,
  unique (org_id, id),
  unique (org_id, name)
);
create index beneficiaries_created_by on beneficiaries (created_by);

-- Transactions --------------------------------------------------------------------
create table transaction_transitions (from_state text not null, to_state text not null, primary key (from_state, to_state));
insert into transaction_transitions values
  ('PROPOSED', 'HELD'), ('PROPOSED', 'UNDER_REVIEW'), ('PROPOSED', 'AWAITING_APPROVAL'), ('PROPOSED', 'APPROVED'),
  ('PROPOSED', 'BLOCKED'), ('PROPOSED', 'REJECTED'), ('PROPOSED', 'CANCELLED'),
  ('HELD', 'UNDER_REVIEW'), ('HELD', 'AWAITING_APPROVAL'), ('HELD', 'APPROVED'), ('HELD', 'BLOCKED'), ('HELD', 'REJECTED'), ('HELD', 'CANCELLED'),
  ('UNDER_REVIEW', 'AWAITING_APPROVAL'), ('UNDER_REVIEW', 'REJECTED'), ('UNDER_REVIEW', 'CANCELLED'),
  ('AWAITING_APPROVAL', 'APPROVED'), ('AWAITING_APPROVAL', 'REJECTED'), ('AWAITING_APPROVAL', 'CANCELLED'),
  ('APPROVED', 'EXECUTING'), ('APPROVED', 'CANCELLED'),
  ('EXECUTING', 'SETTLED'), ('EXECUTING', 'FAILED'), ('EXECUTING', 'OUTCOME_UNKNOWN'),
  ('OUTCOME_UNKNOWN', 'SETTLED'), ('OUTCOME_UNKNOWN', 'FAILED');

create table transactions (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organisations (id),
  kind text not null check (kind in ('internal_transfer', 'external_payment')),
  source_account_id uuid not null,
  destination_account_id uuid not null,
  beneficiary_id uuid,
  amount numeric(78, 0) not null check (amount > 0),
  currency text not null,
  reference text not null check (length(btrim(reference)) between 1 and 140),
  provider text not null check (length(provider) between 1 and 60),
  provider_mode text not null check (provider_mode in ('internal', 'simulated', 'sandbox', 'live')),
  idempotency_key text not null check (length(idempotency_key) between 8 and 100),
  request_fingerprint text not null,
  initiated_by uuid not null references users (id),
  state text not null default 'PROPOSED',
  required_approvals integer not null default 0 check (required_approvals between 0 and 5),
  reviewed_by uuid references users (id),
  reviewed_at timestamptz,
  authorised_at timestamptz,
  executed_at timestamptz,
  finished_at timestamptz,
  provider_reference text check (length(provider_reference) <= 200),
  outcome_note text check (length(outcome_note) <= 500),
  created_at timestamptz not null default now(),
  unique (org_id, idempotency_key),
  unique (org_id, id),
  foreign key (org_id, source_account_id, currency) references ledger_accounts (org_id, id, currency),
  foreign key (org_id, destination_account_id, currency) references ledger_accounts (org_id, id, currency),
  foreign key (org_id, beneficiary_id) references beneficiaries (org_id, id),
  check (source_account_id <> destination_account_id),
  check ((kind = 'external_payment') = (beneficiary_id is not null)),
  check ((kind = 'internal_transfer') = (provider_mode = 'internal')),
  check (reviewed_by is null or reviewed_by <> initiated_by)
);
create index transactions_by_org on transactions (org_id, created_at desc);
create index transactions_by_source on transactions (source_account_id, state);
create index transactions_by_destination on transactions (destination_account_id);
create index transactions_by_beneficiary on transactions (beneficiary_id) where beneficiary_id is not null;
create index transactions_initiated_by on transactions (initiated_by);
create index transactions_reviewed_by on transactions (reviewed_by);

create table transaction_events (
  id bigint generated always as identity primary key,
  org_id uuid not null,
  transaction_id uuid not null,
  seq integer not null,
  from_state text,
  to_state text not null,
  actor_id uuid not null references users (id),
  reason text not null check (length(reason) between 1 and 500),
  occurred_at timestamptz not null default clock_timestamp(),
  unique (transaction_id, seq),
  foreign key (org_id, transaction_id) references transactions (org_id, id)
);
create index transaction_events_actor on transaction_events (actor_id);

create table policy_evaluations (
  id bigint generated always as identity primary key,
  org_id uuid not null,
  transaction_id uuid not null,
  stage text not null check (stage in ('proposal', 'review', 'execution')),
  decision text not null,
  required_approvals integer not null,
  checks jsonb not null,
  risk jsonb,
  engine_version text not null,
  policy_version text not null,
  evaluated_at timestamptz not null default clock_timestamp(),
  foreign key (org_id, transaction_id) references transactions (org_id, id)
);
create index policy_evaluations_by_transaction on policy_evaluations (transaction_id, id desc);

create table transaction_approvals (
  org_id uuid not null,
  transaction_id uuid not null,
  user_id uuid not null references users (id),
  note text check (length(note) <= 500),
  approved_at timestamptz not null default now(),
  primary key (transaction_id, user_id),
  foreign key (org_id, transaction_id) references transactions (org_id, id)
);
create index transaction_approvals_user on transaction_approvals (user_id);

-- Journal ------------------------------------------------------------------------
create table journal_entries (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organisations (id),
  number bigint not null,
  kind text not null check (kind in ('manual', 'transfer', 'payment', 'reversal')),
  description text not null check (length(btrim(description)) between 1 and 200),
  transaction_id uuid unique,
  reverses_id uuid unique,
  posted_by uuid not null references users (id),
  posted_at timestamptz not null default now(),
  unique (org_id, number),
  unique (org_id, id),
  foreign key (org_id, transaction_id) references transactions (org_id, id),
  foreign key (org_id, reverses_id) references journal_entries (org_id, id),
  check ((kind in ('transfer', 'payment')) = (transaction_id is not null)),
  check ((kind = 'reversal') = (reverses_id is not null))
);
create index journal_entries_posted_by on journal_entries (posted_by);

create table journal_lines (
  id bigint generated always as identity primary key,
  org_id uuid not null,
  entry_id uuid not null,
  account_id uuid not null,
  direction text not null check (direction in ('DEBIT', 'CREDIT')),
  amount numeric(78, 0) not null check (amount > 0),
  currency text not null,
  foreign key (org_id, entry_id) references journal_entries (org_id, id),
  foreign key (org_id, account_id, currency) references ledger_accounts (org_id, id, currency)
);
create index journal_lines_by_entry on journal_lines (entry_id);
create index journal_lines_by_account on journal_lines (account_id, id desc);

create function journal_entry_number() returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('ledger:' || new.org_id::text, 0));
  new.number := coalesce((select max(number) from journal_entries where org_id = new.org_id), 0) + 1;
  new.posted_at := now();
  return new;
end $$;
create trigger journal_entry_number before insert on journal_entries for each row execute function journal_entry_number();

-- Lines may be added only in the transaction that creates their entry, and only
-- to open accounts. Each one updates the running totals.
create function journal_line_post() returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if not exists (select 1 from journal_entries where id = new.entry_id and xmin = pg_current_xact_id()::xid) then
    raise exception 'a posted entry cannot be added to' using errcode = 'restrict_violation';
  end if;
  if (select status from ledger_accounts where id = new.account_id) is distinct from 'active' then
    raise exception 'account is not open' using errcode = 'check_violation', constraint = 'ledger_account_open';
  end if;
  insert into account_balances (account_id, org_id, debits, credits)
    values (new.account_id, new.org_id, case new.direction when 'DEBIT' then new.amount else 0 end, case new.direction when 'CREDIT' then new.amount else 0 end)
    on conflict (account_id) do update set debits = account_balances.debits + excluded.debits, credits = account_balances.credits + excluded.credits;
  return new;
end $$;
create trigger journal_line_post before insert on journal_lines for each row execute function journal_line_post();

create function account_balance(account uuid) returns numeric language sql stable set search_path = public, pg_temp as $$
  select coalesce((select case when a.type in ('ASSET', 'EXPENSE') then b.debits - b.credits else b.credits - b.debits end
                   from account_balances b where b.account_id = a.id), 0)
  from ledger_accounts a where a.id = account
$$;

create function journal_entry_check() returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if (select count(*) from journal_lines where entry_id = new.id) < 2 then
    raise exception 'an entry needs at least two lines' using errcode = 'check_violation', constraint = 'journal_entry_balanced';
  end if;
  if exists (select 1 from journal_lines where entry_id = new.id group by currency
             having sum(case direction when 'DEBIT' then amount else -amount end) <> 0) then
    raise exception 'debits and credits differ' using errcode = 'check_violation', constraint = 'journal_entry_balanced';
  end if;
  if exists (select 1 from journal_lines l where l.entry_id = new.id and account_balance(l.account_id) < 0) then
    raise exception 'an account would be overdrawn' using errcode = 'check_violation', constraint = 'account_not_overdrawn';
  end if;
  return null;
end $$;
create constraint trigger journal_entry_check after insert on journal_entries deferrable initially deferred
  for each row execute function journal_entry_check();

-- Transaction rules ----------------------------------------------------------------
create function transaction_event_seal() returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
declare last_event record;
begin
  select seq, to_state into last_event from transaction_events where transaction_id = new.transaction_id order by seq desc limit 1;
  new.seq := coalesce(last_event.seq, 0) + 1;
  new.from_state := last_event.to_state;
  new.occurred_at := clock_timestamp();
  if (new.from_state is null and new.to_state <> 'PROPOSED')
     or (new.from_state is not null and not exists (select 1 from transaction_transitions t where t.from_state = new.from_state and t.to_state = new.to_state)) then
    raise exception 'illegal transaction state change % to %', new.from_state, new.to_state using errcode = 'check_violation', constraint = 'transaction_state_path';
  end if;
  return new;
end $$;
create trigger transaction_event_seal before insert on transaction_events for each row execute function transaction_event_seal();

create function transaction_guard() returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if new.state <> old.state then
    if not exists (select 1 from transaction_transitions t where t.from_state = old.state and t.to_state = new.state) then
      raise exception 'illegal transaction state change % to %', old.state, new.state using errcode = 'check_violation', constraint = 'transaction_state_path';
    end if;
    if new.state = 'APPROVED' and (select count(*) from transaction_approvals where transaction_id = new.id) < new.required_approvals then
      raise exception 'not enough approvals' using errcode = 'check_violation', constraint = 'transaction_needs_approvals';
    end if;
  end if;
  return new;
end $$;
create trigger transaction_guard before update on transactions for each row execute function transaction_guard();

-- At commit: the state must match its recorded history, money must have been
-- posted exactly when the transaction settled, and never otherwise.
create function transaction_consistent() returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
declare current_state text;
begin
  select state into current_state from transactions where id = new.id;
  if current_state is distinct from (select to_state from transaction_events where transaction_id = new.id order by seq desc limit 1) then
    raise exception 'transaction state has no matching history' using errcode = 'check_violation', constraint = 'transaction_history_complete';
  end if;
  if (current_state = 'SETTLED') <> exists (select 1 from journal_entries where transaction_id = new.id) then
    raise exception 'ledger and transaction state disagree' using errcode = 'check_violation', constraint = 'transaction_ledger_agree';
  end if;
  return null;
end $$;
create constraint trigger transaction_consistent after insert or update on transactions deferrable initially deferred
  for each row execute function transaction_consistent();

create function approval_guard() returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
declare t record;
begin
  select initiated_by, state into t from transactions where id = new.transaction_id;
  if t.initiated_by = new.user_id then
    raise exception 'nobody approves their own transaction' using errcode = 'check_violation', constraint = 'approver_is_not_initiator';
  end if;
  if t.state <> 'AWAITING_APPROVAL' then
    raise exception 'transaction is not awaiting approval' using errcode = 'check_violation', constraint = 'approval_when_awaited';
  end if;
  return new;
end $$;
create trigger approval_guard before insert on transaction_approvals for each row execute function approval_guard();

-- Remembers what the payment simulator was told, so that look-ups after a
-- simulated timeout or a restart give a truthful answer. No real money.
create table simulated_payments (
  idempotency_key uuid primary key,
  org_id uuid not null references organisations (id),
  outcome text not null check (outcome in ('settled', 'failed', 'pending')),
  lookups integer not null default 0,
  received_at timestamptz not null default now()
);
create index simulated_payments_by_org on simulated_payments (org_id);

-- Posted and historical records never change ----------------------------------------
do $$
declare t text;
begin
  foreach t in array array['journal_entries', 'journal_lines', 'transaction_events', 'policy_evaluations', 'transaction_approvals', 'transfer_limits', 'transaction_transitions'] loop
    execute format('create trigger %I before update or delete on %I for each row execute function reject_change()', t || '_no_change', t);
    execute format('create trigger %I before truncate on %I for each statement execute function reject_change()', t || '_no_truncate', t);
  end loop;
  foreach t in array array['ledger_accounts', 'account_balances', 'transfer_limits', 'beneficiaries', 'transactions', 'transaction_events', 'policy_evaluations', 'transaction_approvals', 'journal_entries', 'journal_lines', 'simulated_payments'] loop
    execute format('alter table %I enable row level security', t);
    execute format('create policy %I on %I using (org_id = app_org_id()) with check (org_id = app_org_id())', t || '_tenant', t);
    execute format('grant select on %I to solven_app', t);
  end loop;
end $$;
grant select on transaction_transitions to solven_app;
grant execute on function account_balance(uuid) to solven_app;
grant insert on ledger_accounts, transfer_limits, beneficiaries, transactions, transaction_approvals, simulated_payments to solven_app;
grant update (name, status) on ledger_accounts to solven_app;
grant update (details_envelope, key_id, account_hint, details_changed_at, status) on beneficiaries to solven_app;
grant update (state, required_approvals, reviewed_by, reviewed_at, authorised_at, executed_at, finished_at, provider_reference, outcome_note) on transactions to solven_app;
grant update (lookups, outcome) on simulated_payments to solven_app;
grant insert (org_id, transaction_id, to_state, actor_id, reason) on transaction_events to solven_app;
grant insert (org_id, transaction_id, stage, decision, required_approvals, checks, risk, engine_version, policy_version) on policy_evaluations to solven_app;
grant insert (id, org_id, kind, description, transaction_id, reverses_id, posted_by) on journal_entries to solven_app;
grant insert (org_id, entry_id, account_id, direction, amount, currency) on journal_lines to solven_app;
