-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO tenancy.purge_keeps (relation, rows, why) VALUES
  ('payments.invoices', NULL, 'Invoices the Account issued, which the law requires to be kept.'),
  ('payments.payments', NULL, 'Payments the Account took.'),
  ('payments.refunds', NULL, 'Payments the Account returned.'),
  ('payments.account_sales', NULL, 'What the Account sold to its Sub-accounts and was paid.');
