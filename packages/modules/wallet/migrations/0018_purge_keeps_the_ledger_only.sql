-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

DELETE FROM tenancy.purge_keeps WHERE relation = 'wallet.*';
INSERT INTO tenancy.purge_keeps (relation, rows, why) VALUES
  ('wallet.ledger_account', NULL, 'The Wallet''s ledger: its accounts.'),
  ('wallet.balance_row', NULL, 'The Wallet''s ledger: its balances.'),
  ('wallet.line', NULL, 'The Wallet''s ledger: its postings.'),
  ('wallet.transfer', NULL, 'The Wallet''s ledger: transfers between its accounts.'),
  ('wallet.topup', NULL, 'The Wallet''s ledger: top-ups paid.'),
  ('wallet.receipt', NULL, 'The Wallet''s ledger: receipts of top-ups.'),
  ('wallet.reservation', NULL, 'The Wallet''s ledger: holds on its balances.'),
  ('wallet.permit', NULL, 'The Wallet''s ledger: what each hold allowed.'),
  ('wallet.usage_event', NULL, 'The Wallet''s ledger: the usage charged.'),
  ('wallet.deferred_charge', NULL, 'The Wallet''s ledger: usage charged late.'),
  ('wallet.hour_close', NULL, 'The Wallet''s ledger: what each hour close posted.'),
  ('wallet.agency_price', NULL, 'The prices the usage was charged at.'),
  ('wallet.internal_alert', NULL, 'Our own alerts about the ledger.');
