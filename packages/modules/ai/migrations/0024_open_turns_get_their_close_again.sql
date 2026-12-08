-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO engine.scheduled_event (sub_account_id, account_id, key, type, data, run_at, tool)
SELECT c.sub_account_id, c.account_id, 'ai.turn:' || c.turn_key, 'ai.turn.rested', jsonb_build_object('turnKey', c.turn_key), now() + interval '15 minutes', 'ai.turns.close'
  FROM (SELECT DISTINCT sub_account_id, account_id, turn_key FROM ai_calls WHERE turn_open AND sub_account_id IS NOT NULL) c
 WHERE NOT EXISTS (
         SELECT 1 FROM engine.scheduled_event s
          WHERE s.sub_account_id = c.sub_account_id AND s.account_id = c.account_id AND s.key = 'ai.turn:' || c.turn_key)
ON CONFLICT DO NOTHING;
