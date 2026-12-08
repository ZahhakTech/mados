-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE sites_submissions ADD COLUMN mapped jsonb CHECK (mapped IS NULL OR jsonb_typeof(mapped) = 'object');
ALTER TABLE sites_form_checkouts ADD COLUMN mapped jsonb CHECK (mapped IS NULL OR jsonb_typeof(mapped) = 'object');
