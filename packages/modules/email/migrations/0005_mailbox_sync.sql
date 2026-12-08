-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE email_mailboxes ADD COLUMN sync_cursor text, ADD COLUMN sync_deferred_at timestamptz;
