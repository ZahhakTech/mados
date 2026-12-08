-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

DROP INDEX sites_domains_one_holder;
DROP INDEX sites_domains_one_server;
CREATE UNIQUE INDEX sites_domains_one_holder ON sites_domains (host)
  WHERE status = 'verified' OR (status IN ('pending', 'suspended') AND certificate IS NOT NULL);
CREATE UNIQUE INDEX sites_domains_one_server ON sites_domains ((CASE WHEN root_mode = 'redirect-to-www' THEN 'www.' || host ELSE host END))
  WHERE status = 'verified' OR (status IN ('pending', 'suspended') AND certificate IS NOT NULL);
CREATE UNIQUE INDEX sites_domains_one_claim_here ON sites_domains (sub_account_id, account_id, host)
  WHERE status IN ('pending', 'verified', 'suspended');
CREATE UNIQUE INDEX sites_domains_one_server_here ON sites_domains (sub_account_id, account_id, (CASE WHEN root_mode = 'redirect-to-www' THEN 'www.' || host ELSE host END))
  WHERE status IN ('pending', 'verified', 'suspended');
