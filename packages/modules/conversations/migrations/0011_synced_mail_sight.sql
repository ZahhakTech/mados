-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE conversations ADD COLUMN read_at timestamptz;
CREATE INDEX messages_synced_by_conversation ON messages (sub_account_id, account_id, conversation_id, at)
  WHERE mailbox_id IS NOT NULL AND author_kind IS NULL;
