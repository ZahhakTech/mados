-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE report_exports ADD COLUMN holds jsonb CHECK (holds IS NULL OR jsonb_typeof(holds) = 'object');
