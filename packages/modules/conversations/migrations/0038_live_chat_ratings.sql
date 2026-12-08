-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE live_chat_visitors ADD COLUMN rating text CHECK (rating IS NULL OR rating IN ('up', 'down'));
ALTER TABLE live_chat_visitors ADD COLUMN rated_at timestamptz;
