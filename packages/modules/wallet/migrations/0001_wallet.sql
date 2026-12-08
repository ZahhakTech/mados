-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

create schema if not exists wallet;

create function wallet.forbid_change() returns trigger language plpgsql as $$
begin
  raise exception 'wallet.% is append-only', tg_table_name using errcode = 'P0001';
end $$;

create table wallet.ledger_account (
  id               uuid primary key,
  code             text not null unique,
  ledger           text not null,
  type             text not null,
  account_id       uuid,
  sub_account_id   uuid,
  liability_holder text not null,
  created_at       timestamptz not null default clock_timestamp(),
  unique (id, ledger)
);
create index ledger_account_tenant on wallet.ledger_account (account_id, sub_account_id);

create table wallet.transfer (
  id                uuid primary key,
  op_key            text not null unique,
  ledger            text not null,
  kind              text not null,
  item              text,
  account_id        uuid,
  sub_account_id    uuid,
  debit_account_id  uuid not null,
  credit_account_id uuid not null,
  amount            bigint not null check (amount > 0),
  hour              timestamptz,
  payment_account   text,
  payment_ref       text,
  liability_holder  text,
  principal_kind    text,
  principal_id      text,
  reason            text,
  created_at        timestamptz not null,
  check (debit_account_id <> credit_account_id),
  foreign key (debit_account_id, ledger) references wallet.ledger_account (id, ledger),
  foreign key (credit_account_id, ledger) references wallet.ledger_account (id, ledger)
);
create index transfer_debit on wallet.transfer (debit_account_id);
create index transfer_credit on wallet.transfer (credit_account_id);
create index transfer_tenant on wallet.transfer (account_id, sub_account_id, kind);
create index transfer_payment on wallet.transfer (payment_ref) where payment_ref is not null;
create trigger transfer_append_only before update or delete on wallet.transfer
  for each row execute function wallet.forbid_change();

create table wallet.line (
  id                uuid primary key,
  seq               bigint generated always as identity unique,
  ledger            text not null,
  account_id        uuid not null,
  sub_account_id    uuid not null,
  kind              text not null,
  item              text,
  debit_account_id  uuid not null,
  credit_account_id uuid not null,
  amount            bigint not null check (amount > 0),
  op_id             text not null,
  applied_at        timestamptz not null,
  check (debit_account_id <> credit_account_id),
  foreign key (debit_account_id, ledger) references wallet.ledger_account (id, ledger),
  foreign key (credit_account_id, ledger) references wallet.ledger_account (id, ledger)
);
create index line_cursor on wallet.line (sub_account_id, seq);
create trigger line_append_only before update or delete on wallet.line
  for each row execute function wallet.forbid_change();

create table wallet.balance_row (
  id                   uuid primary key,
  kind                 text not null check (kind in ('account', 'slice', 'sub_wallet')),
  account_id           uuid not null,
  sub_account_id       uuid,
  ledger               text not null,
  available_account_id uuid not null unique references wallet.ledger_account (id),
  reserved_account_id  uuid unique references wallet.ledger_account (id),
  available            bigint not null default 0,
  reserved             bigint not null default 0 check (reserved >= 0),
  floor                bigint not null default 0 check (floor <= 0),
  inbound_limit        bigint not null default 0,
  paused               boolean not null default false,
  refill_chunk         bigint check (refill_chunk > 0),
  spend_rate           bigint not null default 0,
  last_spend_at        timestamptz,
  posted_through       bigint not null default 0,
  cause                text,
  updated_at           timestamptz not null default clock_timestamp(),
  check (inbound_limit <= floor),
  check ((kind = 'account') = (sub_account_id is null)),
  check ((kind = 'account') = (reserved_account_id is null)),
  check (kind <> 'account' or available >= 0 or paused),
  check (kind <> 'slice' or available >= inbound_limit)
);
create unique index balance_row_one_per_wallet on wallet.balance_row (account_id, kind, coalesce(sub_account_id, account_id));
create index balance_row_slices on wallet.balance_row (account_id, kind, sub_account_id);

create table wallet.row_change (
  seq              bigint generated always as identity primary key,
  row_id           uuid not null,
  kind             text not null,
  cause            text not null,
  available_before bigint,
  available_after  bigint not null,
  reserved_before  bigint,
  reserved_after   bigint not null,
  floor            bigint not null,
  inbound_limit    bigint not null,
  paused           boolean not null,
  txid             xid8 not null default pg_current_xact_id(),
  at               timestamptz not null default clock_timestamp()
);
create index row_change_row on wallet.row_change (row_id, seq);
create trigger row_change_append_only before update or delete on wallet.row_change
  for each row execute function wallet.forbid_change();

create function wallet.journal_row_change() returns trigger language plpgsql as $$
begin
  if tg_op = 'UPDATE' and new.available = old.available and new.reserved = old.reserved then
    new.cause := null;
    return new;
  end if;
  insert into wallet.row_change (row_id, kind, cause, available_before, available_after, reserved_before, reserved_after, floor, inbound_limit, paused)
  values (new.id, new.kind, coalesce(new.cause, 'unnamed'),
          case when tg_op = 'UPDATE' then old.available end, new.available,
          case when tg_op = 'UPDATE' then old.reserved end, new.reserved,
          new.floor, new.inbound_limit, new.paused);
  new.cause := null;
  return new;
end $$;
create trigger balance_row_journal before insert or update on wallet.balance_row
  for each row execute function wallet.journal_row_change();

create table wallet.reservation (
  id             uuid primary key,
  account_id     uuid not null,
  sub_account_id uuid not null,
  op_id          text not null,
  rebill         boolean not null,
  item           text not null,
  price_version  int not null,
  priced_at      timestamptz not null,
  units          bigint not null check (units >= 0),
  slice_amount   bigint not null check (slice_amount >= 0),
  sub_amount     bigint not null check (sub_amount >= 0),
  unit_slice     bigint not null check (unit_slice >= 0),
  unit_sub       bigint not null check (unit_sub >= 0),
  is_batch       boolean not null,
  members_open   int not null check (members_open >= 0),
  uses_floor     boolean not null,
  extensions     int not null default 0,
  state          text not null check (state in ('held', 'unknown', 'settled', 'expired', 'released_unmatched')),
  deadline       timestamptz not null,
  hold_until     timestamptz not null,
  created_at     timestamptz not null,
  closed_at      timestamptz,
  unique (sub_account_id, op_id)
);
create index reservation_open on wallet.reservation (deadline) where state in ('held', 'unknown');

create table wallet.permit (
  id             uuid primary key,
  reservation_id uuid not null references wallet.reservation (id),
  account_id     uuid not null,
  sub_account_id uuid not null,
  op_id          text not null,
  status         text not null check (status in ('queued', 'attempted', 'cancelled', 'settled', 'released')),
  provider_ref   text,
  created_at     timestamptz not null,
  unique (sub_account_id, op_id)
);
create index permit_reservation on wallet.permit (reservation_id);

create table wallet.usage_event (
  id               uuid primary key,
  account_id       uuid not null,
  sub_account_id   uuid not null,
  op_id            text not null,
  provider         text not null,
  provider_ref     text,
  reservation_id   uuid references wallet.reservation (id),
  direction        text not null check (direction in ('outbound', 'inbound', 'emergency')),
  item             text not null,
  price_version    int not null,
  quantity         bigint not null check (quantity >= 0),
  quantity_out     bigint not null default 0 check (quantity_out >= 0),
  outcome          text not null check (outcome in ('settled', 'charged', 'charged_late', 'deferred', 'released', 'rejected', 'own_key', 'emergency')),
  over_estimate    bigint not null default 0,
  service_location text,
  jurisdiction     text,
  happened_at      timestamptz not null,
  created_at       timestamptz not null,
  unique (sub_account_id, op_id)
);
create unique index usage_event_provider_ref on wallet.usage_event (provider, provider_ref) where provider_ref is not null;
create index usage_event_day on wallet.usage_event (provider, happened_at);
create trigger usage_event_append_only before update or delete on wallet.usage_event
  for each row execute function wallet.forbid_change();

create table wallet.deferred_charge (
  usage_event_id uuid primary key references wallet.usage_event (id),
  account_id     uuid not null,
  sub_account_id uuid not null,
  slice_amount   bigint not null check (slice_amount >= 0),
  lines          jsonb not null,
  created_at     timestamptz not null,
  applied_at     timestamptz
);
create index deferred_charge_open on wallet.deferred_charge (sub_account_id) where applied_at is null;

create table wallet.price_book (
  version    int not null,
  item       text not null,
  per_units  int not null check (per_units > 0),
  price      bigint not null check (price >= 0),
  cost       bigint not null check (cost >= 0),
  provider   text not null,
  valid_from timestamptz not null,
  primary key (version, item)
);

create table wallet.agency_price (
  account_id uuid not null,
  item       text not null,
  valid_from timestamptz not null,
  currency   text not null,
  price      bigint not null check (price >= 0),
  primary key (account_id, item, valid_from)
);

create table wallet.reconciliation_open (
  provider     text not null,
  provider_ref text not null,
  day          date not null,
  reason       text not null,
  created_at   timestamptz not null default clock_timestamp(),
  primary key (provider, provider_ref)
);

create table wallet.internal_alert (
  id             uuid primary key,
  kind           text not null,
  account_id     uuid,
  sub_account_id uuid,
  detail         jsonb not null,
  created_at     timestamptz not null
);

create function wallet.apply_moves(
  p_group int[], p_row uuid[], p_avail bigint[], p_res bigint[], p_limit bigint[], p_cause text[], p_now timestamptz
) returns table (grp int, ok boolean, failed_row uuid, failed_available bigint)
language plpgsql as $$
declare
  n int := coalesce(array_length(p_row, 1), 0);
  cur int := null;
  failed boolean := false;
  bad_row uuid := null;
  bad_av bigint := null;
  applied int[] := '{}';
  j int;
begin
  for i in 1 .. n loop
    if cur is distinct from p_group[i] then
      if cur is not null then
        grp := cur; ok := not failed; failed_row := bad_row; failed_available := bad_av; return next;
      end if;
      cur := p_group[i]; failed := false; bad_row := null; bad_av := null; applied := '{}';
    end if;
    continue when failed;
    update wallet.balance_row b
       set available = b.available + p_avail[i], reserved = b.reserved + p_res[i], cause = p_cause[i], updated_at = p_now
     where b.id = p_row[i]
       and (p_limit[i] is null or b.available + p_avail[i] >= p_limit[i]);
    if found then
      applied := applied || i;
    else
      failed := true;
      bad_row := p_row[i];
      select b.available into bad_av from wallet.balance_row b where b.id = p_row[i];
      foreach j in array applied loop
        update wallet.balance_row b
           set available = b.available - p_avail[j], reserved = b.reserved - p_res[j], cause = 'undo', updated_at = p_now
         where b.id = p_row[j];
      end loop;
    end if;
  end loop;
  if cur is not null then
    grp := cur; ok := not failed; failed_row := bad_row; failed_available := bad_av; return next;
  end if;
end $$;

create function wallet.reserve_batch(
  p_slice uuid, p_sub uuid, p_units bigint, p_min bigint, p_unit_slice bigint, p_unit_sub bigint, p_now timestamptz
) returns table (units bigint, slice_available bigint, sub_available bigint)
language plpgsql as $$
declare
  k bigint := p_units;
  sa bigint;
  wa bigint := null;
begin
  select b.available into sa from wallet.balance_row b where b.id = p_slice;
  if p_unit_slice > 0 then k := least(k, greatest(sa, 0) / p_unit_slice); end if;
  if p_sub is not null then
    select b.available into wa from wallet.balance_row b where b.id = p_sub;
    if p_unit_sub > 0 then k := least(k, greatest(wa, 0) / p_unit_sub); end if;
  end if;
  if k < greatest(p_min, 1) then
    units := 0; slice_available := sa; sub_available := wa; return next; return;
  end if;
  update wallet.balance_row b
     set available = b.available - k * p_unit_slice, reserved = b.reserved + k * p_unit_slice, cause = 'reserve', updated_at = p_now
   where b.id = p_slice and b.available - k * p_unit_slice >= 0;
  if not found then raise exception 'wallet: the slice row refused a batch reservation' using errcode = 'P0001'; end if;
  if p_sub is not null then
    update wallet.balance_row b
       set available = b.available - k * p_unit_sub, reserved = b.reserved + k * p_unit_sub, cause = 'reserve', updated_at = p_now
     where b.id = p_sub and b.available - k * p_unit_sub >= 0;
    if not found then raise exception 'wallet: the Sub-account Wallet row refused a batch reservation' using errcode = 'P0001'; end if;
  end if;
  units := k;
  select b.available into slice_available from wallet.balance_row b where b.id = p_slice;
  if p_sub is not null then select b.available into sub_available from wallet.balance_row b where b.id = p_sub; end if;
  return next;
end $$;
