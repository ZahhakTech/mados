-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE SCHEMA meta_messaging;
REVOKE ALL ON SCHEMA meta_messaging FROM PUBLIC;

CREATE TABLE meta_messaging.sends (
  ref text PRIMARY KEY CHECK (ref <> '' AND length(ref) <= 200),
  channel text NOT NULL CHECK (channel IN ('whatsapp', 'facebook', 'instagram')),
  account text NOT NULL CHECK (account <> '' AND length(account) <= 100),
  provider_id text CHECK (provider_id <> '' AND length(provider_id) <= 300),
  asked_at timestamptz NOT NULL DEFAULT now(),
  seen_at timestamptz
);
CREATE INDEX sends_by_age ON meta_messaging.sends (asked_at);

CREATE TABLE meta_messaging.whatsapp_numbers (
  phone_number_id text PRIMARY KEY CHECK (phone_number_id ~ '^[0-9]{1,30}$'),
  waba_id text NOT NULL CHECK (waba_id ~ '^[0-9]{1,30}$'),
  display_number text NOT NULL CHECK (display_number ~ '^[0-9]{6,20}$'),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX whatsapp_numbers_by_waba ON meta_messaging.whatsapp_numbers (waba_id);

ALTER TABLE meta_messaging.sends ENABLE ROW LEVEL SECURITY;
ALTER TABLE meta_messaging.sends FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON meta_messaging.sends TO mados_migrator USING (true) WITH CHECK (true);
ALTER TABLE meta_messaging.whatsapp_numbers ENABLE ROW LEVEL SECURITY;
ALTER TABLE meta_messaging.whatsapp_numbers FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON meta_messaging.whatsapp_numbers TO mados_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON meta_messaging.sends, meta_messaging.whatsapp_numbers FROM PUBLIC;
