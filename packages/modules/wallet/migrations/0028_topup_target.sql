-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

alter table wallet.topup
  add column claimed_at timestamptz,
  add column target_provider text,
  add column target_payment_account text,
  add column target_card_token text;

insert into secrets.plain_columns (relation, column_name, why) values
  ('wallet.topup', 'target_card_token', 'The provider''s id for the saved card a top-up''s charge was fixed to, which only the provider key of the account it was saved at (never stored here) can charge.');
