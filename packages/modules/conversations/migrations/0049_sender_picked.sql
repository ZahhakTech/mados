-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE messages ADD COLUMN sender_picked boolean NOT NULL DEFAULT true;
ALTER TABLE messages ALTER COLUMN sender_picked SET DEFAULT false;
