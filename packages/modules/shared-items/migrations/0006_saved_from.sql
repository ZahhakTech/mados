-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE shared_items ADD COLUMN saved jsonb CHECK (saved IS NULL OR jsonb_typeof(saved) = 'object');
