-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

UPDATE ai_agents SET draft = jsonb_set(draft, '{voice,aiNotice}', 'null'::jsonb)
 WHERE draft -> 'voice' ->> 'aiNotice' IN ('You are speaking with an AI assistant.', 'You''re speaking with an AI assistant.');
UPDATE ai_agent_versions SET definition = jsonb_set(definition, '{voice,aiNotice}', 'null'::jsonb)
 WHERE definition -> 'voice' ->> 'aiNotice' IN ('You are speaking with an AI assistant.', 'You''re speaking with an AI assistant.');
