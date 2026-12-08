-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE ai_routine_runs ADD COLUMN resume jsonb;

UPDATE engine.due_tools
   SET planned_by = (SELECT array_agg(DISTINCT p ORDER BY p) FROM unnest(planned_by || '{routines.run,routines.webhook.receive}'::text[]) p),
       planned_by_kinds = (SELECT array_agg(DISTINCT k ORDER BY k) FROM unnest(planned_by_kinds || '{provider}'::text[]) k)
 WHERE tool = 'routines.due';
