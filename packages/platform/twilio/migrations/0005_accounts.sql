-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE twilio.accounts (
  account_sid text PRIMARY KEY CHECK (account_sid ~ '^AC[0-9a-f]{32}$'),
  parent_sid text NOT NULL CHECK (parent_sid ~ '^AC[0-9a-f]{32}$'),
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE twilio.accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE twilio.accounts FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON twilio.accounts TO mados_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON twilio.accounts FROM PUBLIC;
