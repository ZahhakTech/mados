-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

-- contract: none the columns are new and nullable, so the release before, which never writes them, leaves them empty
ALTER TABLE ai_voice_calls ADD COLUMN alive_at timestamptz, ADD COLUMN rejoin_at timestamptz;
