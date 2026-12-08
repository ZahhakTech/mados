-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE membership_progress ADD COLUMN started_at timestamptz;

UPDATE membership_progress
   SET started_at = LEAST(updated_at, completed_at)
 WHERE started_at IS NULL
   AND (completed_at IS NOT NULL OR position_seconds > 0);
