-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE bulk_jobs ADD COLUMN source jsonb CHECK (source IS NULL OR jsonb_typeof(source) = 'object');
