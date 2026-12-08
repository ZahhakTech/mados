-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

create table wallet.hour_close (
  sub_account_id uuid not null,
  account_id     uuid not null,
  from_seq       bigint not null check (from_seq >= 0),
  to_seq         bigint not null,
  closed_at      timestamptz not null,
  primary key (sub_account_id, account_id, from_seq),
  check (to_seq > from_seq)
);

create table wallet.reconciled_day (
  provider  text not null,
  day       date not null,
  op_key    text not null,
  adjust    bigint not null,
  absorbed  bigint not null,
  missing   integer not null check (missing >= 0),
  ran_at    timestamptz not null,
  primary key (provider, day)
);

alter table wallet.hour_close enable row level security;
alter table wallet.hour_close force row level security;
create policy migrator_all on wallet.hour_close to mados_migrator using (true) with check (true);
alter table wallet.reconciled_day enable row level security;
alter table wallet.reconciled_day force row level security;
create policy migrator_all on wallet.reconciled_day to mados_migrator using (true) with check (true);

insert into wallet.hour_close (sub_account_id, account_id, from_seq, to_seq, closed_at)
select b.sub_account_id, b.account_id, 0, b.posted_through, now()
  from wallet.balance_row b
 where b.kind = 'slice' and b.posted_through > 0;
