-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

create table wallet.waiting_provider_event (
  event_key        text primary key,
  account_id       uuid not null,
  payment_ref      text not null,
  event            jsonb not null,
  received_at      timestamptz not null
);
create index waiting_provider_event_payment on wallet.waiting_provider_event (payment_ref);
alter table wallet.waiting_provider_event enable row level security;
alter table wallet.waiting_provider_event force row level security;
create policy migrator_all on wallet.waiting_provider_event to mados_migrator using (true) with check (true);
