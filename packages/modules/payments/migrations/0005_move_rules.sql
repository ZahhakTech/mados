-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('payments.*', 'moves', 'The Sub-account''s Payment accounts, catalogue, invoices, orders, subscriptions and their numbering go with it.');
