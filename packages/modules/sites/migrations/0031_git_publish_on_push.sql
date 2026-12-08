-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE sites_git_links
  ADD COLUMN publish_on_push boolean NOT NULL DEFAULT false,
  ADD COLUMN landed_commit text CHECK (landed_commit IS NULL OR char_length(landed_commit) <= 100),
  ADD COLUMN landed_version integer;
