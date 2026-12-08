-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE workflow_enrollments ALTER COLUMN record_kind DROP NOT NULL;
ALTER TABLE workflow_enrollments ALTER COLUMN record_id DROP NOT NULL;
ALTER TABLE workflow_enrollments ADD CONSTRAINT workflow_enrollments_record_whole CHECK ((record_kind IS NULL) = (record_id IS NULL));
