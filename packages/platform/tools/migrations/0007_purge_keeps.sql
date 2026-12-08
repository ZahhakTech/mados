-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO tenancy.purge_keeps (relation, rows, why) VALUES
  ('public.tool_operations', NULL, 'Operation ids expire on their own within days, and the purge''s own call holds one until it ends.');
