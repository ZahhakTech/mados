-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE SCHEMA twilio;
REVOKE ALL ON SCHEMA twilio FROM PUBLIC;

CREATE TABLE twilio.numbers (
  number text PRIMARY KEY CHECK (number ~ '^\+[1-9][0-9]{6,14}$'),
  ref text NOT NULL UNIQUE CHECK (ref ~ '^PN[0-9a-f]{32}$'),
  number_sid text CHECK (number_sid ~ '^PN[0-9a-f]{32}$'),
  account_sid text NOT NULL CHECK (account_sid ~ '^AC[0-9a-f]{32}$'),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE twilio.sends (
  ref text PRIMARY KEY CHECK (ref <> ''),
  account_sid text NOT NULL,
  from_number text NOT NULL,
  to_number text NOT NULL,
  body_sha256 text NOT NULL CHECK (body_sha256 ~ '^[0-9a-f]{64}$'),
  provider_id text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sends_created ON twilio.sends (created_at);

CREATE TABLE twilio.media (
  token_sha256 text PRIMARY KEY CHECK (token_sha256 ~ '^[0-9a-f]{64}$'),
  content_type text NOT NULL,
  content bytea NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE INDEX media_expires ON twilio.media (expires_at);

ALTER TABLE twilio.numbers ENABLE ROW LEVEL SECURITY;
ALTER TABLE twilio.numbers FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON twilio.numbers TO mados_migrator USING (true) WITH CHECK (true);
ALTER TABLE twilio.sends ENABLE ROW LEVEL SECURITY;
ALTER TABLE twilio.sends FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON twilio.sends TO mados_migrator USING (true) WITH CHECK (true);
ALTER TABLE twilio.media ENABLE ROW LEVEL SECURITY;
ALTER TABLE twilio.media FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON twilio.media TO mados_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON twilio.numbers, twilio.sends, twilio.media FROM PUBLIC;
