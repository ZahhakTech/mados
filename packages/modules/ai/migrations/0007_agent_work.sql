-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE ai_agent_threads ADD COLUMN handed_to uuid;

INSERT INTO engine.due_tools (tool, why) VALUES
  ('live-ai-agents.follow-ups.due', 'A Live AI agent''s follow-up after the silence its author set, queued as its next turn.'),
  ('live-ai-agents.rest.due', 'A quiet conversation''s summary in its agent''s log, queued as the agent''s next turn.'),
  ('knowledge-bases.crawl.refresh', 'A knowledge base''s website read again at the refresh its Admin chose.');
