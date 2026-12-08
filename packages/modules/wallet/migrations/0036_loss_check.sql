-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

create table wallet.loss_record (
  provider  text not null,
  ref       text not null,
  parent    text,
  day       date not null,
  cost      bigint not null check (cost >= 0),
  primary key (provider, ref)
);
create index loss_record_parent on wallet.loss_record (provider, parent) where parent is not null;

create table wallet.loss_check (
  provider        text not null,
  provider_ref    text not null,
  day             date not null,
  account_id      uuid,
  sub_account_id  uuid,
  usage_id        uuid,
  item            text,
  price_version   int,
  refs            int not null check (refs > 0),
  charged         bigint not null,
  cost            bigint not null check (cost >= 0),
  shortfall       bigint not null check (shortfall >= 0),
  alerted         bigint not null default 0 check (alerted >= 0),
  first_seen      timestamptz not null,
  last_seen       timestamptz not null,
  primary key (provider, provider_ref)
);
create index loss_check_short on wallet.loss_check (day) where shortfall > 0;

create table wallet.loss_checked_day (
  provider     text not null,
  day          date not null,
  checked_at   timestamptz not null,
  records      int not null check (records >= 0),
  charges      int not null check (charges >= 0),
  below_cost   int not null check (below_cost >= 0),
  unattributed bigint not null check (unattributed >= 0),
  primary key (provider, day)
);

alter table wallet.loss_record enable row level security;
alter table wallet.loss_record force row level security;
create policy migrator_all on wallet.loss_record to mados_migrator using (true) with check (true);
alter table wallet.loss_check enable row level security;
alter table wallet.loss_check force row level security;
create policy migrator_all on wallet.loss_check to mados_migrator using (true) with check (true);
alter table wallet.loss_checked_day enable row level security;
alter table wallet.loss_checked_day force row level security;
create policy migrator_all on wallet.loss_checked_day to mados_migrator using (true) with check (true);

insert into tenancy.purge_keeps (relation, rows, why) values
  ('wallet.loss_check', null, 'Our own check of what a charge cost us against what it was charged.');
