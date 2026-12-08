-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('wallet.billing_card', 'dropped', 'The client''s card is saved at the old Account''s Payment account, which alone can charge it: the new Account adds a card of its own.'),
  ('wallet.cap', 'dropped', 'Spending caps are the old Account''s settings for the client; the new Account sets its own.'),
  ('wallet.alert_setting', 'dropped', 'A Sub-account Wallet''s low-balance level belongs to the old Account''s rebilling; the new Account sets its own.'),
  ('wallet.auto_recharge', 'dropped', 'A Sub-account Wallet''s automatic top-up charges the card the old Account keeps; the new Account sets its own.'),
  ('wallet.usage_export', 'dropped', 'Usage exports show the old Account''s prices, which the new Account never sees.');
