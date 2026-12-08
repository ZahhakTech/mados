-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE conversations ADD COLUMN post_id text;

CREATE INDEX conversations_by_post ON conversations (sub_account_id, account_id, contact_id, channel_account_id, post_id)
  WHERE post_id IS NOT NULL AND deleted_at IS NULL;
