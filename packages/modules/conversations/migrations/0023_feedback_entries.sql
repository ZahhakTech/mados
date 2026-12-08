-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE messages DROP CONSTRAINT messages_kind_check;
ALTER TABLE messages ADD CONSTRAINT messages_kind_check CHECK (kind IN ('message', 'comment', 'call', 'voicemail', 'feedback'));
ALTER TABLE messages ADD COLUMN rating smallint CHECK (rating BETWEEN 1 AND 5);
