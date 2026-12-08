-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE account_profile (
  account_id uuid PRIMARY KEY REFERENCES accounts (id),
  email text,
  phone text,
  website text,
  address jsonb CHECK (address IS NULL OR jsonb_typeof(address) = 'object'),
  country text CHECK (country IS NULL OR country ~ '^[A-Z]{2}$'),
  niche text,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0)
);
ALTER TABLE account_profile ENABLE ROW LEVEL SECURITY;
ALTER TABLE account_profile FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON account_profile TO mados_migrator USING (true) WITH CHECK (true);
SELECT tenancy.account_rows_policies('public.account_profile'::regclass, 'account_id = tenancy.account_id() AND tenancy.sub_account_id() IS NULL', false);
GRANT SELECT, INSERT, UPDATE ON account_profile TO mados_app;
