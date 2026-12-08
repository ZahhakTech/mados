-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE ai_voice_calls ADD COLUMN turn_claim text, ADD COLUMN turn_claimed_at timestamptz;
