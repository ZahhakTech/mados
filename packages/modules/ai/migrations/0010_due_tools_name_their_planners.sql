-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

UPDATE engine.due_tools SET planned_by = '{routines.create,routines.update,routines.triggers.set,routines.resume,routines.takeover}'
 WHERE tool = 'routines.due';
UPDATE engine.due_tools SET planned_by = '{live-ai-agents.turns.run}', planned_by_kinds = '{live-ai-agent}'
 WHERE tool IN ('live-ai-agents.follow-ups.due', 'live-ai-agents.rest.due');
UPDATE engine.due_tools SET planned_by = '{knowledge-bases.crawl.start,knowledge-bases.crawl.schedule,knowledge-bases.sources.add}'
 WHERE tool = 'knowledge-bases.crawl.refresh';
