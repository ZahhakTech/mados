-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE platform_sign_in_attempts (
  account_id uuid NOT NULL REFERENCES accounts (id),
  who_sha256 text NOT NULL CHECK (who_sha256 ~ '^[0-9a-f]{64}$'),
  failures integer NOT NULL DEFAULT 0 CHECK (failures >= 0),
  last_failed_at timestamptz,
  paused_until timestamptz,
  told_at timestamptz,
  PRIMARY KEY (account_id, who_sha256)
);
ALTER TABLE platform_sign_in_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform_sign_in_attempts FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON platform_sign_in_attempts TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_own_account ON platform_sign_in_attempts TO mados_app
  USING (account_id = tenancy.account_id()) WITH CHECK (account_id = tenancy.account_id());
