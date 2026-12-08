-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE ai_calls DROP CONSTRAINT ai_calls_kind_check;
ALTER TABLE ai_calls ADD CONSTRAINT ai_calls_kind_check CHECK (kind IN ('text', 'image', 'transcribe', 'speech', 'embed', 'search', 'video', 'voice'));

INSERT INTO engine.due_tools (tool, why, planned_by, planned_by_kinds) VALUES
  ('ai.turns.close', 'A model turn left open and quiet since: closed, and what its calls used charged against its Wallet hold.',
   '{ai.gateway.call,assistant.messages.send,routines.runs.step,live-ai-agents.run}', '{live-ai-agent}'),
  ('live-ai-agents.calls.end', 'An AI call in a voice room past its longest length whose end never came: ended, and its started minutes charged.',
   '{live-ai-agents.outbound.start,live-ai-agents.test}', '{provider,live-ai-agent}');

CREATE INDEX ai_calls_by_principal ON ai_calls (sub_account_id, principal_kind, principal_id);
