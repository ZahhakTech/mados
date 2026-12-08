-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE slack_connections ADD COLUMN workspace_name text CHECK (workspace_name IS NULL OR length(workspace_name) <= 500);
ALTER TABLE slack_connections ADD COLUMN channel_ids jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(channel_ids) = 'object');
