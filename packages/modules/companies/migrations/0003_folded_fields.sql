-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE companies
  ADD COLUMN name_folded text COLLATE "C" GENERATED ALWAYS AS (lower(name)) STORED,
  ADD COLUMN city_folded text COLLATE "C" GENERATED ALWAYS AS (lower(city)) STORED;

DROP INDEX companies_by_name;
DROP INDEX companies_by_city;
CREATE INDEX companies_name_folded ON companies (sub_account_id, account_id, name_folded, id);
CREATE INDEX companies_city_folded ON companies (sub_account_id, account_id, city_folded, id) WHERE city_folded IS NOT NULL;
