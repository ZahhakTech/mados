-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

create table wallet.topup (
  id               uuid primary key,
  account_id       uuid not null,
  sub_account_id   uuid,
  op_key           text not null unique,
  kind             text not null check (kind in ('topup', 'client-topup')),
  amount           bigint not null check (amount > 0),
  tax              bigint not null default 0 check (tax >= 0),
  currency         text not null,
  state            text not null check (state in ('charging', 'posted', 'declined')),
  payment_account  text,
  payment_ref      text,
  liability        text not null check (liability in ('ours', 'account')),
  receipt_id       uuid,
  principal_kind   text not null,
  principal_id     text not null,
  day              date not null,
  created_at       timestamptz not null,
  posted_at        timestamptz,
  check ((kind = 'client-topup') = (sub_account_id is not null))
);
create index topup_day on wallet.topup (account_id, day);
create index topup_sub_day on wallet.topup (sub_account_id, day) where sub_account_id is not null;
create index topup_payment on wallet.topup (payment_ref) where payment_ref is not null;

create table wallet.receipt (
  id             uuid primary key,
  account_id     uuid not null,
  sub_account_id uuid,
  kind           text not null check (kind in ('topup', 'client-topup')),
  amount         bigint not null,
  tax            bigint not null,
  currency       text not null,
  topup_id       uuid not null unique references wallet.topup (id),
  brand_id       uuid,
  file_id        uuid,
  issued_at      timestamptz not null
);
create index receipt_account on wallet.receipt (account_id, issued_at);

create table wallet.provider_event (
  event_key   text primary key,
  type        text not null,
  applied     boolean not null,
  received_at timestamptz not null
);

create table wallet.cap (
  sub_account_id         uuid not null,
  account_id             uuid not null,
  id                     uuid not null,
  daily                  bigint check (daily >= 0),
  monthly                bigint check (monthly >= 0),
  currency               text not null default 'USD',
  client_topups_per_day  bigint check (client_topups_per_day >= 0),
  client_currency        text,
  version                bigint not null default 1 check (version > 0),
  primary key (sub_account_id, account_id),
  unique (sub_account_id, account_id, id),
  foreign key (sub_account_id, account_id) references public.sub_accounts (id, account_id)
);

create table wallet.alert_setting (
  account_id     uuid not null,
  id             uuid not null,
  sub_account_id uuid,
  level          bigint check (level >= 0),
  currency       text not null,
  version        bigint not null default 1 check (version > 0),
  primary key (account_id, id),
  foreign key (sub_account_id, account_id) references public.sub_accounts (id, account_id)
);

create table wallet.auto_recharge (
  account_id     uuid not null,
  id             uuid not null,
  sub_account_id uuid,
  is_on          boolean not null,
  threshold      bigint not null check (threshold > 0),
  amount         bigint not null check (amount > 0),
  monthly_limit  bigint not null check (monthly_limit > 0),
  currency       text not null,
  stopped_reason text,
  version        bigint not null default 1 check (version > 0),
  primary key (account_id, id),
  foreign key (sub_account_id, account_id) references public.sub_accounts (id, account_id)
);

create table wallet.usage_export (
  account_id     uuid not null,
  id             uuid not null,
  sub_account_id uuid,
  from_day       date,
  to_day         date,
  row_count      int not null,
  csv            text not null,
  principal_kind text not null,
  principal_id   text not null,
  created_at     timestamptz not null,
  primary key (account_id, id),
  foreign key (sub_account_id, account_id) references public.sub_accounts (id, account_id)
);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['topup', 'receipt', 'provider_event', 'cap', 'alert_setting', 'auto_recharge', 'usage_export'] LOOP
    EXECUTE format('ALTER TABLE wallet.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE wallet.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY migrator_all ON wallet.%I TO mados_migrator USING (true) WITH CHECK (true)', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['alert_setting', 'auto_recharge', 'usage_export'] LOOP
    EXECUTE format(
      'CREATE POLICY app_in_scope ON wallet.%I TO mados_app
         USING (account_id = tenancy.account_id() AND (sub_account_id = ANY (tenancy.sub_account_ids())
                OR (sub_account_id IS NULL AND tenancy.sub_account_id() IS NULL)))
         WITH CHECK (account_id = tenancy.account_id() AND (sub_account_id = ANY (tenancy.sub_account_ids())
                OR (sub_account_id IS NULL AND tenancy.sub_account_id() IS NULL)))',
      t);
  END LOOP;
END
$$;

CREATE POLICY app_read ON wallet.cap FOR SELECT TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
CREATE POLICY app_insert ON wallet.cap FOR INSERT TO mados_app
  WITH CHECK (account_id = tenancy.account_id() AND tenancy.sub_account_id() IS NULL AND sub_account_id = ANY (tenancy.sub_account_ids()));
CREATE POLICY app_update ON wallet.cap FOR UPDATE TO mados_app
  USING (account_id = tenancy.account_id() AND tenancy.sub_account_id() IS NULL AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND tenancy.sub_account_id() IS NULL AND sub_account_id = ANY (tenancy.sub_account_ids()));

GRANT SELECT, INSERT, UPDATE ON wallet.cap, wallet.alert_setting, wallet.auto_recharge TO mados_app;
GRANT SELECT, INSERT ON wallet.usage_export TO mados_app;
