-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE messages ADD COLUMN bulk_job_id uuid;
CREATE INDEX messages_by_bulk_job ON messages (sub_account_id, account_id, bulk_job_id) WHERE bulk_job_id IS NOT NULL;
