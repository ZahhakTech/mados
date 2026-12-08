-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE email_mailboxes ADD COLUMN first_connected_at timestamptz;
UPDATE email_mailboxes SET first_connected_at = connected_at WHERE first_connected_at IS NULL;
