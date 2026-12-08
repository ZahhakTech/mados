-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE platform_grant_spends (
  account_id uuid NOT NULL REFERENCES accounts (id),
  grant_id text NOT NULL CHECK (grant_id <> ''),
  key text NOT NULL CHECK (key <> ''),
  kind text NOT NULL CHECK (kind IN ('spend', 'raise')),
  amount_micros bigint NOT NULL CHECK (amount_micros >= 0),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  tool text NOT NULL CHECK (tool <> ''),
  at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, grant_id, key),
  CHECK ((kind = 'raise') = (key LIKE 'approval:%'))
);

ALTER TABLE platform_grant_spends ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform_grant_spends FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON platform_grant_spends TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_select ON platform_grant_spends FOR SELECT TO mados_app USING (account_id = tenancy.account_id());
CREATE POLICY app_insert ON platform_grant_spends FOR INSERT TO mados_app WITH CHECK (account_id = tenancy.account_id() AND kind = 'raise');
GRANT SELECT, INSERT ON platform_grant_spends TO mados_app;
