-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE workflow_versions ADD COLUMN contracts jsonb CHECK (contracts IS NULL OR jsonb_typeof(contracts) = 'object');
