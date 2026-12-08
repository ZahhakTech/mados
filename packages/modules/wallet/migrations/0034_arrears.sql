-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

create table wallet.arrears (
  row_id         uuid primary key,
  account_id     uuid not null,
  sub_account_id uuid not null,
  since          timestamptz not null
);

alter table wallet.arrears enable row level security;
alter table wallet.arrears force row level security;
create policy migrator_all on wallet.arrears to mados_migrator using (true) with check (true);
