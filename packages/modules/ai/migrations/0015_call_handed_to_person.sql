-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE ai_voice_calls DROP CONSTRAINT ai_voice_calls_state_check;
ALTER TABLE ai_voice_calls ADD CONSTRAINT ai_voice_calls_state_check CHECK (state IN ('waiting', 'live', 'person', 'ended'));
