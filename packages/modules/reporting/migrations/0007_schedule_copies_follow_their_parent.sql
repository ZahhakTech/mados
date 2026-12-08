-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE report_schedules ADD COLUMN parent_id uuid;
CREATE INDEX report_schedules_by_parent ON report_schedules (account_id, parent_id) WHERE parent_id IS NOT NULL;
