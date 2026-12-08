-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE UNIQUE INDEX sites_domains_one_server ON sites_domains ((CASE WHEN root_mode = 'redirect-to-www' THEN 'www.' || host ELSE host END))
  WHERE status IN ('pending', 'verified', 'suspended');
