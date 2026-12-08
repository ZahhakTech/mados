-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE messages ADD COLUMN status_reason text CHECK (status_reason IS NULL OR status_reason ~ '^[a-z][a-z-]*$');
