-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.notes', 'moves', 'The sample notes of the Sub-account go with it.'),
  ('public.tool_operations', 'moves', 'Saved results of calls made in the Sub-account, so a retry after the move still replays.');
