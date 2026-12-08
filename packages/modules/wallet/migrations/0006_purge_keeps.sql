-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO tenancy.purge_keeps (relation, rows, why) VALUES
  ('wallet.*', NULL, 'The Wallet''s ledger: balances, postings, top-ups, receipts and the usage charged.');
