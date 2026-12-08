-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE identity.clients ADD COLUMN app_client_id text;
UPDATE identity.clients SET app_client_id = client_id WHERE surface = 'app';
ALTER TABLE identity.clients ADD CONSTRAINT clients_app_names_its_app CHECK ((surface = 'app') = (app_client_id IS NOT NULL));
CREATE UNIQUE INDEX clients_app_once_per_host ON identity.clients (account_id, host, app_client_id) WHERE surface = 'app';

CREATE TABLE identity.app_client_links (
  account_id uuid NOT NULL,
  brand_id uuid NOT NULL,
  host text NOT NULL,
  app_client_id text NOT NULL CHECK (btrim(app_client_id) <> ''),
  service_app_id text NOT NULL CHECK (btrim(service_app_id) <> ''),
  service_client_id text NOT NULL CHECK (btrim(service_client_id) <> ''),
  service_secret_id uuid NOT NULL,
  secret_sha256 text NOT NULL CHECK (secret_sha256 ~ '^[0-9a-f]{64}$'),
  redirect_uris text[] NOT NULL CHECK (cardinality(redirect_uris) > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, host, app_client_id),
  UNIQUE (account_id, service_client_id),
  FOREIGN KEY (account_id, brand_id, host) REFERENCES identity.hosts (account_id, brand_id, host) ON DELETE CASCADE,
  FOREIGN KEY (account_id, service_secret_id) REFERENCES secrets.secrets (account_id, id)
);
ALTER TABLE identity.app_client_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE identity.app_client_links FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON identity.app_client_links TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_own_account ON identity.app_client_links TO mados_app
  USING (account_id = tenancy.account_id()) WITH CHECK (account_id = tenancy.account_id());

INSERT INTO secrets.plain_columns (relation, column_name, why) VALUES
  ('identity.app_client_links', 'secret_sha256', 'The SHA-256 of a developer app''s client secret, as the platform keeps it; the secret itself is shown to its developer once and kept nowhere.');

DROP FUNCTION identity.host_client(text, text);
CREATE FUNCTION identity.host_client(p_host text, p_client_id text)
  RETURNS TABLE (surface text, audience text, app_client_id text)
  LANGUAGE sql STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT c.surface, c.audience, c.app_client_id FROM identity.clients c
    JOIN identity.hosts h ON h.account_id = c.account_id AND h.brand_id = c.brand_id AND h.host = c.host
    WHERE c.host = p_host AND c.client_id = p_client_id AND h.removed_at IS NULL
  $$;
REVOKE ALL ON FUNCTION identity.host_client(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION identity.host_client(text, text) TO mados_app;
