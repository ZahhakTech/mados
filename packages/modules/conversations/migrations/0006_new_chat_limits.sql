-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE live_chat_visitors ADD COLUMN opened_from text CHECK (opened_from IS NULL OR opened_from ~ '^[0-9a-f]{64}$');
CREATE INDEX live_chat_visitors_new_by_widget ON live_chat_visitors (sub_account_id, account_id, channel_account_id, created_at);
CREATE INDEX live_chat_visitors_new_by_address ON live_chat_visitors (sub_account_id, account_id, opened_from, created_at) WHERE opened_from IS NOT NULL;
