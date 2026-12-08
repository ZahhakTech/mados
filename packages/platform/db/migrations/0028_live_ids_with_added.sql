-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

DROP INDEX records_live_ids;
CREATE INDEX records_live_ids ON records (sub_account_id, account_id, kind, id) INCLUDE (created_at) WHERE deleted_at IS NULL;
