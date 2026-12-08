-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

-- contract: none the column is new and nullable, so the release before, which never writes it, leaves it empty
ALTER TABLE ai_voice_calls ADD COLUMN room_first boolean;
