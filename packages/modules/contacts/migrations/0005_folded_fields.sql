-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE contacts
  ADD COLUMN first_name_folded text COLLATE "C" GENERATED ALWAYS AS (lower(first_name)) STORED,
  ADD COLUMN last_name_folded text COLLATE "C" GENERATED ALWAYS AS (lower(last_name)) STORED,
  ADD COLUMN city_folded text COLLATE "C" GENERATED ALWAYS AS (lower(city)) STORED,
  ADD COLUMN company_name_folded text COLLATE "C" GENERATED ALWAYS AS (lower(company_name)) STORED;

DROP INDEX contacts_by_first_name;
DROP INDEX contacts_by_last_name;
CREATE INDEX contacts_first_name_folded ON contacts (sub_account_id, account_id, first_name_folded, id);
CREATE INDEX contacts_last_name_folded ON contacts (sub_account_id, account_id, last_name_folded, id) WHERE last_name_folded IS NOT NULL;
CREATE INDEX contacts_city_folded ON contacts (sub_account_id, account_id, city_folded, id) WHERE city_folded IS NOT NULL;
CREATE INDEX contacts_company_name_folded ON contacts (sub_account_id, account_id, company_name_folded, id) WHERE company_name_folded IS NOT NULL;
CREATE INDEX contact_values_folded ON contact_values (sub_account_id, account_id, kind, (value COLLATE "C"), contact_id);
