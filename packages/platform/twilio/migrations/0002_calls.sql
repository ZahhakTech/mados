-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE twilio.calls (
  call_sid text PRIMARY KEY CHECK (call_sid ~ '^CA[0-9a-f]{32}$'),
  account_sid text NOT NULL CHECK (account_sid ~ '^AC[0-9a-f]{32}$'),
  kind text NOT NULL CHECK (kind IN ('inbound', 'call', 'user', 'drop')),
  number text NOT NULL,
  conference boolean NOT NULL DEFAULT false,
  joins text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX calls_created ON twilio.calls (created_at);

CREATE TABLE twilio.keys (
  account_sid text PRIMARY KEY CHECK (account_sid ~ '^AC[0-9a-f]{32}$'),
  key_sid text NOT NULL CHECK (key_sid ~ '^SK[0-9a-f]{32}$'),
  sealed bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE twilio.calls ENABLE ROW LEVEL SECURITY;
ALTER TABLE twilio.calls FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON twilio.calls TO mados_migrator USING (true) WITH CHECK (true);
ALTER TABLE twilio.keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE twilio.keys FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON twilio.keys TO mados_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON twilio.calls, twilio.keys FROM PUBLIC;
