-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE twilio.sender_names (
  ref text PRIMARY KEY CHECK (ref ~ '^sender-name:[0-9a-f-]{36}$'),
  account_sid text NOT NULL CHECK (account_sid ~ '^AC[0-9a-f]{32}$'),
  service_sid text NOT NULL CHECK (service_sid ~ '^MG[0-9a-f]{32}$'),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 11),
  sid text NOT NULL CHECK (sid ~ '^AI[0-9a-fA-F]{32}$'),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE twilio.sender_names ENABLE ROW LEVEL SECURITY;
ALTER TABLE twilio.sender_names FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON twilio.sender_names TO mados_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON twilio.sender_names FROM PUBLIC;
