-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

create table wallet.exchange_rate (
  day      date primary key,
  per_euro jsonb not null,
  read_at  timestamptz not null
);

alter table wallet.exchange_rate enable row level security;
alter table wallet.exchange_rate force row level security;
create policy migrator_all on wallet.exchange_rate to mados_migrator using (true) with check (true);
