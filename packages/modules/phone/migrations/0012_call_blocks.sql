-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO engine.due_tools (tool, why, planned_by, planned_by_kinds) VALUES
  ('calls.blocks.next', 'An outbound call''s next block of minutes held in the Wallet, or its end once the Wallet cannot cover it.', '{calls.start,calls.answer}', '{provider}');
