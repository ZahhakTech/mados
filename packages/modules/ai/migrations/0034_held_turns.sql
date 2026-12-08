-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE ai_calls ADD COLUMN waived boolean NOT NULL DEFAULT false;

UPDATE engine.due_tools SET planned_by = planned_by || '{sites.projects.generate,sites.generations.step}'::text[]
 WHERE tool = 'ai.turns.close' AND NOT (planned_by @> '{sites.projects.generate}'::text[]);
