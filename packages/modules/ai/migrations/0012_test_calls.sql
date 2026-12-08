-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE ai_voice_calls ADD COLUMN test boolean NOT NULL DEFAULT false;
ALTER TABLE ai_voice_calls ALTER COLUMN agent_version DROP NOT NULL;
ALTER TABLE ai_voice_calls ADD CONSTRAINT ai_voice_calls_answered_by CHECK (test OR agent_version IS NOT NULL);
