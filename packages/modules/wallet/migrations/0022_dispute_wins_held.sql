-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

create table wallet.dispute_win_held (
  op_key         text primary key,
  payment_ref    text not null,
  ledger         text not null,
  account_id     uuid not null,
  sub_account_id uuid,
  amount         bigint not null check (amount > 0),
  received_at    timestamptz not null,
  applied_at     timestamptz
);
create index dispute_win_held_open on wallet.dispute_win_held (payment_ref, ledger) where applied_at is null;

alter table wallet.dispute_win_held enable row level security;
alter table wallet.dispute_win_held force row level security;
create policy migrator_all on wallet.dispute_win_held to mados_migrator using (true) with check (true);

INSERT INTO tenancy.purge_keeps (relation, rows, why) VALUES
  ('wallet.dispute_win_held', NULL, 'The Wallet''s ledger: a won dispute that arrived before its dispute.')
ON CONFLICT DO NOTHING;
