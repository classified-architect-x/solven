-- Bitcoin wallets that SOLVEN can watch but never spend from, and payments
-- prepared for their owner to sign. Also: network fees on transactions, and an
-- approval that stays tied to the account details it was given for.

-- Network fees --------------------------------------------------------------------
alter table transactions
  add column fee_limit numeric(78, 0) not null default 0 check (fee_limit >= 0),
  add column fee_paid numeric(78, 0) check (fee_paid >= 0),
  add column fee_account_id uuid,
  add constraint transactions_fee_account_fkey foreign key (org_id, fee_account_id, currency) references ledger_accounts (org_id, id, currency),
  add constraint transactions_fee_needs_account check ((fee_limit > 0) = (fee_account_id is not null)),
  add constraint transactions_fee_only_external check (fee_limit = 0 or kind = 'external_payment'),
  add constraint transactions_fee_paid_expected check (fee_paid is null or fee_account_id is not null);
create index transactions_by_fee_account on transactions (fee_account_id) where fee_account_id is not null;

-- An approval is for one set of account details. Changing them starts a new
-- version, and a payment proposed for an older version can no longer be sent.
alter table beneficiaries add column details_version integer not null default 1;
alter table transactions add column beneficiary_version integer default 1;
alter table transactions alter column beneficiary_version drop default;
alter table transactions add constraint transactions_beneficiary_version check (beneficiary_id is null or beneficiary_version is not null);

create function beneficiary_details_version() returns trigger language plpgsql set search_path = public, pg_temp as $$
begin
  -- Re-encrypting the same details under a new key does not touch details_changed_at.
  new.details_version := old.details_version + case when new.details_changed_at is distinct from old.details_changed_at then 1 else 0 end;
  return new;
end $$;
create trigger beneficiary_details_version before update on beneficiaries for each row execute function beneficiary_details_version();

-- Watch-only wallets -----------------------------------------------------------------
create table bitcoin_wallets (
  id uuid primary key,
  org_id uuid not null references organisations (id),
  name text not null check (length(btrim(name)) between 1 and 100),
  network text not null check (network in ('mainnet', 'signet')),
  currency text not null,
  ledger_account_id uuid not null,
  fee_account_id uuid not null,
  -- The public descriptor. It cannot spend, but it reveals every past and future address.
  descriptor_envelope text not null,
  key_id text not null,
  descriptor_hash text not null check (descriptor_hash ~ '^[0-9a-f]{64}$'),
  status text not null default 'active' check (status in ('active', 'archived')),
  confirmed numeric(78, 0),
  pending numeric(78, 0),
  next_receive integer check (next_receive >= 0),
  block_height integer check (block_height >= 0),
  refreshed_at timestamptz,
  created_by uuid not null references users (id),
  created_at timestamptz not null default now(),
  unique (org_id, id),
  foreign key (org_id, ledger_account_id, currency) references ledger_accounts (org_id, id, currency),
  foreign key (org_id, fee_account_id, currency) references ledger_accounts (org_id, id, currency),
  check (ledger_account_id <> fee_account_id),
  -- Test coins can never be recorded as bitcoin, or the reverse.
  constraint bitcoin_wallet_currency check ((network = 'mainnet' and currency = 'BTC') or (network = 'signet' and currency = 'TBTC'))
);
create unique index bitcoin_wallets_one_per_account on bitcoin_wallets (org_id, ledger_account_id) where status = 'active';
create unique index bitcoin_wallets_linked_once on bitcoin_wallets (org_id, descriptor_hash) where status = 'active';
create index bitcoin_wallets_fee_account on bitcoin_wallets (fee_account_id);
create index bitcoin_wallets_created_by on bitcoin_wallets (created_by);

-- Payments prepared for signing ---------------------------------------------------------
create table bitcoin_payments (
  transaction_id uuid primary key,
  org_id uuid not null,
  wallet_id uuid not null,
  txid text not null unique check (txid ~ '^[0-9a-f]{64}$'),
  psbt text not null check (length(psbt) between 10 and 8000000),
  recipient_address text not null check (length(recipient_address) between 20 and 100),
  amount numeric(78, 0) not null check (amount > 0),
  fee numeric(78, 0) not null check (fee > 0),
  virtual_size integer not null check (virtual_size > 0),
  change_index integer check (change_index >= 0),
  change_address text,
  change_amount numeric(78, 0) not null check (change_amount >= 0),
  prepared_at timestamptz not null default now(),
  -- Once given out, it may be signed and sent at any time without SOLVEN knowing.
  released_at timestamptz,
  released_by uuid references users (id),
  signed_tx text check (length(signed_tx) <= 8000000),
  broadcast_at timestamptz,
  broadcast_by uuid references users (id),
  withdrawn_at timestamptz,
  closed_at timestamptz,
  foreign key (org_id, transaction_id) references transactions (org_id, id),
  foreign key (org_id, wallet_id) references bitcoin_wallets (org_id, id),
  check ((change_amount > 0) = (change_index is not null and change_address is not null)),
  constraint bitcoin_payment_withdrawn_unreleased check (withdrawn_at is null or (released_at is null and broadcast_at is null)),
  constraint bitcoin_payment_broadcast_signed check (broadcast_at is null or (signed_tx is not null and released_at is not null))
);
create index bitcoin_payments_by_wallet on bitcoin_payments (wallet_id) where closed_at is null;
create index bitcoin_payments_released_by on bitcoin_payments (released_by);
create index bitcoin_payments_broadcast_by on bitcoin_payments (broadcast_by);

-- The coins each payment uses. A coin belongs to one unfinished payment at a time.
create table bitcoin_payment_coins (
  transaction_id uuid not null references bitcoin_payments (transaction_id),
  org_id uuid not null references organisations (id),
  wallet_id uuid not null,
  txid text not null check (txid ~ '^[0-9a-f]{64}$'),
  vout integer not null check (vout >= 0),
  value numeric(78, 0) not null check (value > 0),
  reserved boolean not null default true,
  primary key (transaction_id, txid, vout),
  foreign key (org_id, wallet_id) references bitcoin_wallets (org_id, id)
);
create unique index bitcoin_coin_reserved_once on bitcoin_payment_coins (wallet_id, txid, vout) where reserved;

-- What is prepared must be exactly what was approved, and only on a test network.
-- Allowing real bitcoin here takes a new, reviewed migration as well as new code.
create function bitcoin_payment_guard() returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
declare t record; w record;
begin
  if tg_op = 'INSERT' then
    select * into t from transactions where id = new.transaction_id;
    select * into w from bitcoin_wallets where id = new.wallet_id;
    if w.network is distinct from 'signet' then
      raise exception 'real bitcoin payments are switched off' using errcode = 'check_violation', constraint = 'bitcoin_test_network_only';
    end if;
    if t.state is distinct from 'EXECUTING' or t.provider <> 'bitcoin-' || w.network or t.source_account_id <> w.ledger_account_id
       or t.amount <> new.amount or new.fee > t.fee_limit then
      raise exception 'the prepared payment differs from the approved one' using errcode = 'check_violation', constraint = 'bitcoin_payment_as_approved';
    end if;
    return new;
  end if;
  if (old.released_at is not null and new.released_at is distinct from old.released_at)
     or (old.withdrawn_at is not null and new is distinct from old and new.closed_at is not distinct from old.closed_at)
     or (old.closed_at is not null and new is distinct from old) then
    raise exception 'this step cannot be undone' using errcode = 'restrict_violation', constraint = 'bitcoin_payment_one_way';
  end if;
  return new;
end $$;
create trigger bitcoin_payment_guard before insert or update on bitcoin_payments for each row execute function bitcoin_payment_guard();

-- A finished transaction frees its coins in the same step, so neither can be forgotten.
create function bitcoin_payment_close() returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if new.state in ('SETTLED', 'FAILED') and new.state <> old.state then
    update bitcoin_payments set closed_at = now() where transaction_id = new.id and closed_at is null;
    update bitcoin_payment_coins set reserved = false where transaction_id = new.id and reserved;
  end if;
  return null;
end $$;
create trigger bitcoin_payment_close after update of state on transactions for each row execute function bitcoin_payment_close();

-- The entry for a payment must take exactly the amount plus the fee out of the source account.
create or replace function transaction_consistent() returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
declare t record;
begin
  select * into t from transactions where id = new.id;
  if t.state is distinct from (select to_state from transaction_events where transaction_id = new.id order by seq desc limit 1) then
    raise exception 'transaction state has no matching history' using errcode = 'check_violation', constraint = 'transaction_history_complete';
  end if;
  if (t.state = 'SETTLED') <> exists (select 1 from journal_entries where transaction_id = new.id) then
    raise exception 'ledger and transaction state disagree' using errcode = 'check_violation', constraint = 'transaction_ledger_agree';
  end if;
  if t.state = 'SETTLED' and t.kind = 'external_payment' and t.amount + coalesce(t.fee_paid, 0) is distinct from
     (select sum(case l.direction when 'CREDIT' then l.amount else -l.amount end) from journal_entries e join journal_lines l on l.entry_id = e.id
      where e.transaction_id = new.id and l.account_id = t.source_account_id) then
    raise exception 'the ledger entry does not match the payment' using errcode = 'check_violation', constraint = 'transaction_ledger_agree';
  end if;
  return null;
end $$;

do $$
declare t text;
begin
  foreach t in array array['bitcoin_wallets', 'bitcoin_payments', 'bitcoin_payment_coins'] loop
    execute format('alter table %I enable row level security', t);
    execute format('create policy %I on %I using (org_id = app_org_id()) with check (org_id = app_org_id())', t || '_tenant', t);
    execute format('grant select, insert on %I to solven_app', t);
  end loop;
end $$;
grant update (status, confirmed, pending, next_receive, block_height, refreshed_at) on bitcoin_wallets to solven_app;
grant update (released_at, released_by, signed_tx, broadcast_at, broadcast_by, withdrawn_at) on bitcoin_payments to solven_app;
grant update (fee_paid) on transactions to solven_app;
