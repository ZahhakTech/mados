-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE email_messages ADD COLUMN track_opens boolean NOT NULL DEFAULT false;
ALTER TABLE email_messages ADD COLUMN track_clicks boolean NOT NULL DEFAULT false;
UPDATE email_messages SET track_opens = true, track_clicks = true WHERE via <> 'mailbox';
