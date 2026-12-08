-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE tool_rights ADD COLUMN own boolean NOT NULL DEFAULT false;
CREATE UNIQUE INDEX tool_rights_one_own ON tool_rights (tool) WHERE own;
