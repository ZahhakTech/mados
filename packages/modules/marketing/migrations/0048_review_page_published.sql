-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE review_pages ALTER COLUMN status SET DEFAULT 'published';
UPDATE review_pages SET status = 'published' WHERE status = 'draft';
