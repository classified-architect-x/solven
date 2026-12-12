-- Bank statements: what the bank says happened, kept beside the ledger and never mixed
-- with it. Importing one moves no money and posts nothing.

-- When something really happened, if that is not the day it was written down. ---------------
alter table journal_entries add column happened_on date;
-- One day of room for places ahead of UTC.
alter table journal_entries add constraint entry_not_from_the_future check (happened_on is null or happened_on <= (posted_at at time zone 'utc')::date + 1);
grant insert (happened_on) on journal_entries to solven_app;

-- How the statements of one ledger account are read ------------------------------------------
create table statement_accounts (
  ledger_account_id uuid primary key,
  org_id uuid not null,
  -- The bank account number, encrypted, so that another account's statement is recognised.
  account_envelope text,
  key_id text,
  account_hint text check (length(account_hint) <= 4),
  csv_layout jsonb check (jsonb_typeof(csv_layout) = 'object'),
  foreign key (org_id, ledger_account_id) references ledger_accounts (org_id, id),
  check ((account_envelope is null) = (key_id is null) and (account_envelope is null) = (account_hint is null))
);
create index statement_accounts_by_org on statement_accounts (org_id);

-- One row for each imported file. The file itself is not kept.
create table statements (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  ledger_account_id uuid not null,
  format text not null check (format in ('csv', 'ofx', 'camt.053', 'mt940')),
  file_name text not null check (length(file_name) between 1 and 200),
  file_hash text not null check (file_hash ~ '^[0-9a-f]{64}$'),
  starts_on date not null,
  ends_on date not null,
  -- As the bank sees the account: minus means it is owed money.
  opening numeric(78, 0),
  closing numeric(78, 0),
  closing_on date,
  -- The bank's own balances prove that the file is complete.
  checked boolean not null,
  added integer not null check (added >= 0),
  imported_by uuid not null references users (id),
  imported_at timestamptz not null default clock_timestamp(),
  unique (org_id, id),
  foreign key (org_id, ledger_account_id) references ledger_accounts (org_id, id),
  check (starts_on <= ends_on),
  check ((closing is null) = (closing_on is null))
);
create index statements_by_account on statements (ledger_account_id, imported_at desc);
create index statements_imported_by on statements (imported_by);

-- A match says that certain bank lines and certain ledger lines are the same money.
create table statement_matches (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  ledger_account_id uuid not null,
  how text not null check (how in ('automatic', 'manual', 'recorded')),
  matched_by uuid not null references users (id),
  matched_at timestamptz not null default now(),
  undone_by uuid references users (id),
  undone_at timestamptz,
  unique (org_id, id),
  foreign key (org_id, ledger_account_id) references ledger_accounts (org_id, id),
  check ((undone_by is null) = (undone_at is null))
);
create index statement_matches_by_account on statement_matches (ledger_account_id, matched_at desc) where undone_at is null;
create index statement_matches_matched_by on statement_matches (matched_by);
create index statement_matches_undone_by on statement_matches (undone_by);

create table statement_lines (
  id bigint generated always as identity primary key,
  org_id uuid not null,
  ledger_account_id uuid not null,
  statement_id uuid not null,
  -- "opening": what was in the account before the first statement began.
  kind text not null default 'line' check (kind in ('opening', 'line')),
  happened_on date not null,
  -- Plus: money came in. Minus: money went out.
  amount numeric(78, 0) not null check (amount <> 0),
  description text not null check (length(description) between 1 and 500),
  fingerprint text not null,
  occurrence integer not null check (occurrence > 0),
  match_id uuid,
  constraint statement_line_once unique (ledger_account_id, fingerprint, occurrence),
  foreign key (org_id, statement_id) references statements (org_id, id) on delete cascade,
  foreign key (org_id, ledger_account_id) references ledger_accounts (org_id, id),
  foreign key (org_id, match_id) references statement_matches (org_id, id)
);
create unique index statement_lines_one_opening on statement_lines (ledger_account_id) where kind = 'opening';
create index statement_lines_by_statement on statement_lines (org_id, statement_id);
create index statement_lines_by_day on statement_lines (ledger_account_id, happened_on);
create index statement_lines_open on statement_lines (ledger_account_id) where match_id is null;
create index statement_lines_by_match on statement_lines (match_id) where match_id is not null;

-- The key makes sure that a ledger line explains only one thing.
create table statement_match_entries (
  journal_line_id bigint primary key references journal_lines (id),
  org_id uuid not null,
  match_id uuid not null,
  foreign key (org_id, match_id) references statement_matches (org_id, id)
);
create index statement_match_entries_by_match on statement_match_entries (match_id);

-- Rules ------------------------------------------------------------------------------------------
-- Both sides of a match must be equal to the cent and belong to the same account. An undone
-- match holds nothing.
create function statement_match_check(checked uuid) returns void language plpgsql security definer set search_path = public, pg_temp as $$
declare m record; bank record; book record;
begin
  select * into m from statement_matches where id = checked;
  if not found then return; end if;
  select count(*) as n, coalesce(sum(amount), 0) as total, coalesce(bool_and(org_id = m.org_id and ledger_account_id = m.ledger_account_id), true) as same
    into bank from statement_lines where match_id = m.id;
  select count(*) as n, coalesce(sum(case l.direction when 'DEBIT' then l.amount else -l.amount end), 0) as total,
         coalesce(bool_and(l.org_id = m.org_id and l.account_id = m.ledger_account_id), true) as same
    into book from statement_match_entries e join journal_lines l on l.id = e.journal_line_id where e.match_id = m.id;
  if m.undone_at is not null then
    if bank.n + book.n > 0 then
      raise exception 'an undone match holds nothing' using errcode = 'check_violation', constraint = 'statement_match_balanced';
    end if;
  elsif bank.n + book.n < 2 or bank.total <> book.total or not bank.same or not book.same then
    raise exception 'both sides of a match must be equal' using errcode = 'check_violation', constraint = 'statement_match_balanced';
  end if;
end $$;

create function statement_match_consistent() returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if tg_table_name = 'statement_matches' then
    perform statement_match_check(new.id);
  else
    if tg_op <> 'INSERT' and old.match_id is not null then perform statement_match_check(old.match_id); end if;
    if tg_op <> 'DELETE' and new.match_id is not null then perform statement_match_check(new.match_id); end if;
  end if;
  return null;
end $$;
create constraint trigger statement_matches_consistent after insert or update on statement_matches deferrable initially deferred
  for each row execute function statement_match_consistent();
-- Most lines arrive unmatched. Not looking at those keeps large files quick.
create constraint trigger statement_lines_added after insert on statement_lines deferrable initially deferred
  for each row when (new.match_id is not null) execute function statement_match_consistent();
create constraint trigger statement_lines_changed after update on statement_lines deferrable initially deferred
  for each row when (new.match_id is distinct from old.match_id) execute function statement_match_consistent();
create constraint trigger statement_lines_removed after delete on statement_lines deferrable initially deferred
  for each row when (old.match_id is not null) execute function statement_match_consistent();
create constraint trigger statement_match_entries_consistent after insert or update or delete on statement_match_entries deferrable initially deferred
  for each row execute function statement_match_consistent();

create function statement_match_guard() returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if old.undone_at is not null then
    raise exception 'an undone match stays undone' using errcode = 'restrict_violation';
  end if;
  return new;
end $$;
create trigger statement_match_guard before update on statement_matches for each row execute function statement_match_guard();
create trigger statement_matches_no_delete before delete on statement_matches for each row execute function reject_change();

-- Later imports were compared with earlier ones, so they can only be taken back in turn.
create function statement_guard() returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if exists (select 1 from statements s where s.ledger_account_id = old.ledger_account_id and s.imported_at > old.imported_at) then
    raise exception 'only the newest import can be removed' using errcode = 'restrict_violation', constraint = 'statement_newest_first';
  end if;
  return old;
end $$;
create trigger statement_guard before delete on statements for each row execute function statement_guard();

-- What does not fit --------------------------------------------------------------------------------
-- These run with the rights of whoever asks, so row-level security applies to the API.

-- What the bank says was in the account at the end of the newest statement, less what the
-- imported lines add up to. Not zero: a line is missing or doubled. Null: the bank gave no balance.
create function statement_gap(account uuid) returns numeric language sql stable set search_path = public, pg_temp as $$
  select s.closing - coalesce((select sum(l.amount) from statement_lines l where l.ledger_account_id = account and l.happened_on <= s.closing_on), 0)
  from statements s
  where s.ledger_account_id = account and s.closing is not null
    and (select f.opening from statements f where f.ledger_account_id = account order by f.imported_at limit 1) is not null
  order by s.closing_on desc, s.imported_at desc limit 1
$$;

-- Ledger lines old enough that a statement should have shown them by now, but none does.
create function entries_not_on_statement(account uuid) returns setof bigint language sql stable set search_path = public, pg_temp as $$
  select l.id from journal_lines l join journal_entries e on e.id = l.entry_id
  where l.account_id = account
    and coalesce(e.happened_on, (e.posted_at at time zone 'utc')::date) <= (select max(s.ends_on) from statements s where s.ledger_account_id = account) - 5
    and not exists (select 1 from statement_match_entries m where m.journal_line_id = l.id)
$$;

insert into alert_kinds values
  ('statement_gap', 'warning', 'ledger:read', true),
  ('entry_not_on_statement', 'warning', 'ledger:read', true),
  ('statement_unexplained', 'info', 'ledger:read', true);

-- As before, with statements added. Someone who has just imported a file is still working on
-- it, so nothing is said for the first hour.
create or replace view alert_conditions as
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
    where a.kind = 'payment_not_recorded' and a.closed_at is null and t.state in ('EXECUTING', 'OUTCOME_UNKNOWN')
  union all
  select s.org_id, found.kind, s.ledger_account_id::text
    from (select org_id, ledger_account_id from statements group by org_id, ledger_account_id having max(imported_at) < now() - interval '1 hour') s
    cross join lateral (
      select 'statement_gap' as kind where statement_gap(s.ledger_account_id) <> 0
      union all
      select 'entry_not_on_statement' where exists (select 1 from entries_not_on_statement(s.ledger_account_id))
      union all
      select 'statement_unexplained' where exists (select 1 from statement_lines l where l.ledger_account_id = s.ledger_account_id and l.match_id is null)
    ) found;

-- Access ---------------------------------------------------------------------------------------------
do $$
declare t text;
begin
  foreach t in array array['statement_accounts', 'statements', 'statement_lines', 'statement_matches', 'statement_match_entries'] loop
    execute format('alter table %I enable row level security', t);
    execute format('create policy %I on %I using (org_id = app_org_id()) with check (org_id = app_org_id())', t || '_tenant', t);
    execute format('grant select on %I to solven_app', t);
    execute format('create trigger %I before truncate on %I for each statement execute function reject_change()', t || '_no_truncate', t);
  end loop;
end $$;
grant insert, delete, update (account_envelope, key_id, account_hint, csv_layout) on statement_accounts to solven_app;
grant insert (id, org_id, ledger_account_id, format, file_name, file_hash, starts_on, ends_on, opening, closing, closing_on, checked, added, imported_by), delete on statements to solven_app;
-- Lines are never changed, and go only together with their statement.
grant insert (org_id, ledger_account_id, statement_id, kind, happened_on, amount, description, fingerprint, occurrence), update (match_id) on statement_lines to solven_app;
grant insert (id, org_id, ledger_account_id, how, matched_by), update (undone_by, undone_at) on statement_matches to solven_app;
grant insert, delete on statement_match_entries to solven_app;
revoke all on function statement_match_check(uuid) from public;
grant execute on function statement_gap(uuid), entries_not_on_statement(uuid) to solven_app;
