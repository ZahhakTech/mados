-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.shared_item_copies', 'dropped', 'A link to the old Account''s shared item; the copy stays the Sub-account''s own object.');
