-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE identity.refresh_chains (
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  host text NOT NULL,
  client_id text NOT NULL CHECK (btrim(client_id) <> ''),
  subject text NOT NULL CHECK (btrim(subject) <> ''),
  started_at timestamptz NOT NULL,
  handle_sha256 text NOT NULL UNIQUE CHECK (handle_sha256 ~ '^[0-9a-f]{64}$'),
  sealed text NOT NULL,
  renewed_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz,
  PRIMARY KEY (account_id, id)
);
CREATE INDEX refresh_chains_by_subject ON identity.refresh_chains (account_id, subject) WHERE ended_at IS NULL;
ALTER TABLE identity.refresh_chains ENABLE ROW LEVEL SECURITY;
ALTER TABLE identity.refresh_chains FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON identity.refresh_chains TO mados_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON identity.refresh_chains FROM PUBLIC;

INSERT INTO secrets.plain_columns (relation, column_name, why) VALUES
  ('identity.refresh_chains', 'handle_sha256', 'The SHA-256 of the refresh handle a client holds; the handle itself is kept nowhere.'),
  ('identity.refresh_chains', 'sealed', 'Zitadel''s refresh token, sealed with AES-256-GCM under the sign-in service''s seal key, never in the clear.');
