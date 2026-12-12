-- Purchase orders, deliveries and invoices. Suppliers are beneficiaries.

create table purchase_orders (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organisations (id),
  supplier_id uuid not null,
  number text not null check (length(btrim(number)) between 1 and 40),
  currency text not null check (currency ~ '^[A-Z]{3,5}$'),
  status text not null default 'draft' check (status in ('draft', 'approved', 'cancelled')),
  expected_on date,
  created_by uuid not null references users (id),
  created_at timestamptz not null default now(),
  approved_by uuid references users (id),
  approved_at timestamptz,
  unique (org_id, number),
  unique (org_id, id),
  foreign key (org_id, supplier_id) references beneficiaries (org_id, id),
  constraint order_approver_is_not_creator check (approved_by is null or approved_by <> created_by),
  check ((status = 'approved') = (approved_by is not null))
);
create index purchase_orders_supplier on purchase_orders (supplier_id);
create index purchase_orders_created_by on purchase_orders (created_by);
create index purchase_orders_approved_by on purchase_orders (approved_by);

create table purchase_order_lines (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  order_id uuid not null,
  line_no integer not null check (line_no > 0),
  description text not null check (length(btrim(description)) between 1 and 200),
  quantity bigint not null check (quantity > 0),
  unit_price numeric(78, 0) not null check (unit_price >= 0),
  unique (order_id, line_no),
  unique (org_id, id),
  foreign key (org_id, order_id) references purchase_orders (org_id, id)
);

create table deliveries (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  order_id uuid not null,
  note text check (length(note) <= 500),
  received_by uuid not null references users (id),
  received_at timestamptz not null default now(),
  unique (org_id, id),
  foreign key (org_id, order_id) references purchase_orders (org_id, id)
);
create index deliveries_by_order on deliveries (order_id);
create index deliveries_received_by on deliveries (received_by);

create table delivery_lines (
  org_id uuid not null,
  delivery_id uuid not null,
  order_line_id uuid not null,
  quantity bigint not null check (quantity > 0),
  primary key (delivery_id, order_line_id),
  foreign key (org_id, delivery_id) references deliveries (org_id, id),
  foreign key (org_id, order_line_id) references purchase_order_lines (org_id, id)
);
create index delivery_lines_by_order_line on delivery_lines (order_line_id);

create table invoices (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organisations (id),
  supplier_id uuid not null,
  order_id uuid not null,
  number text not null check (length(btrim(number)) between 1 and 60),
  currency text not null check (currency ~ '^[A-Z]{3,5}$'),
  total numeric(78, 0) not null check (total > 0),
  due_on date,
  status text not null check (status in ('matched', 'disputed', 'cancelled')),
  discrepancies jsonb not null default '[]'::jsonb,
  transaction_id uuid unique,
  created_by uuid not null references users (id),
  created_at timestamptz not null default now(),
  unique (org_id, id),
  foreign key (org_id, supplier_id) references beneficiaries (org_id, id),
  foreign key (org_id, order_id) references purchase_orders (org_id, id),
  foreign key (org_id, transaction_id) references transactions (org_id, id),
  constraint only_matched_invoices_are_paid check (transaction_id is null or status = 'matched')
);
-- The same supplier cannot submit the same invoice number twice.
create unique index invoices_no_duplicates on invoices (org_id, supplier_id, lower(btrim(number))) where status <> 'cancelled';
create index invoices_by_order on invoices (order_id);
create index invoices_created_by on invoices (created_by);

create table invoice_lines (
  org_id uuid not null,
  invoice_id uuid not null,
  order_line_id uuid not null,
  quantity bigint not null,
  unit_price numeric(78, 0) not null check (unit_price >= 0),
  primary key (invoice_id, order_line_id),
  foreign key (org_id, invoice_id) references invoices (org_id, id),
  foreign key (org_id, order_line_id) references purchase_order_lines (org_id, id)
);
create index invoice_lines_by_order_line on invoice_lines (order_line_id);

do $$
declare t text;
begin
  foreach t in array array['purchase_order_lines', 'deliveries', 'delivery_lines', 'invoice_lines'] loop
    execute format('create trigger %I before update or delete on %I for each row execute function reject_change()', t || '_no_change', t);
  end loop;
  foreach t in array array['purchase_orders', 'purchase_order_lines', 'deliveries', 'delivery_lines', 'invoices', 'invoice_lines'] loop
    execute format('alter table %I enable row level security', t);
    execute format('create policy %I on %I using (org_id = app_org_id()) with check (org_id = app_org_id())', t || '_tenant', t);
    execute format('grant select, insert on %I to solven_app', t);
  end loop;
end $$;
grant update (status, approved_by, approved_at) on purchase_orders to solven_app;
grant update (status, discrepancies, transaction_id) on invoices to solven_app;
