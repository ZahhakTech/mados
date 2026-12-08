-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE tickets DROP COLUMN links;
CREATE INDEX tickets_queue ON tickets (sub_account_id, status, created_at DESC);
