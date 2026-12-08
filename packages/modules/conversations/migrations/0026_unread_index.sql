-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE INDEX conversations_unread ON conversations (sub_account_id, account_id, last_activity_at DESC) WHERE unread_count > 0 AND deleted_at IS NULL;
