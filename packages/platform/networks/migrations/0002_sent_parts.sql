-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE meta_messaging.sent_parts (
  account text NOT NULL CHECK (account <> '' AND length(account) <= 100),
  provider_id text NOT NULL CHECK (provider_id <> '' AND length(provider_id) <= 300),
  ref text NOT NULL CHECK (ref <> '' AND length(ref) <= 200),
  sent_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account, provider_id)
);
CREATE INDEX sent_parts_by_age ON meta_messaging.sent_parts (sent_at);

ALTER TABLE meta_messaging.sent_parts ENABLE ROW LEVEL SECURITY;
ALTER TABLE meta_messaging.sent_parts FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON meta_messaging.sent_parts TO mados_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON meta_messaging.sent_parts FROM PUBLIC;
