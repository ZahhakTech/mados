-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE messages ADD COLUMN buttons jsonb NOT NULL DEFAULT '[]';
ALTER TABLE conversations ADD COLUMN suggested_reply text, ADD COLUMN suggested_at timestamptz;
