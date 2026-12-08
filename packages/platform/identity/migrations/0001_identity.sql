-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE SCHEMA identity;
GRANT USAGE ON SCHEMA identity TO mados_app;

CREATE TABLE identity.hosts (
  account_id uuid NOT NULL,
  brand_id uuid NOT NULL,
  host text NOT NULL CHECK (
    host ~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:[0-9]{1,5})?$'
  ),
  kind text NOT NULL CHECK (kind IN ('app', 'portal')),
  removed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, brand_id, host),
  FOREIGN KEY (account_id, brand_id) REFERENCES public.brands (account_id, id)
);
CREATE UNIQUE INDEX hosts_active_once ON identity.hosts (host) WHERE removed_at IS NULL;

CREATE TABLE identity.clients (
  account_id uuid NOT NULL,
  brand_id uuid NOT NULL,
  host text NOT NULL,
  surface text NOT NULL CHECK (surface IN ('web', 'cli')),
  client_id text NOT NULL CHECK (btrim(client_id) <> ''),
  audience text NOT NULL CHECK (btrim(audience) <> ''),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, brand_id, host, surface),
  UNIQUE (account_id, client_id),
  FOREIGN KEY (account_id, brand_id, host) REFERENCES identity.hosts (account_id, brand_id, host) ON DELETE CASCADE
);

CREATE TABLE identity.subjects (
  account_id uuid NOT NULL,
  subject text NOT NULL CHECK (btrim(subject) <> ''),
  user_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, subject),
  UNIQUE (account_id, user_id),
  FOREIGN KEY (account_id, user_id) REFERENCES public.users (account_id, id) ON DELETE CASCADE
);

ALTER TABLE identity.hosts ENABLE ROW LEVEL SECURITY;
ALTER TABLE identity.hosts FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON identity.hosts TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_own_account ON identity.hosts TO mados_app
  USING (account_id = tenancy.account_id()) WITH CHECK (account_id = tenancy.account_id());

ALTER TABLE identity.clients ENABLE ROW LEVEL SECURITY;
ALTER TABLE identity.clients FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON identity.clients TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_own_account ON identity.clients TO mados_app
  USING (account_id = tenancy.account_id()) WITH CHECK (account_id = tenancy.account_id());

ALTER TABLE identity.subjects ENABLE ROW LEVEL SECURITY;
ALTER TABLE identity.subjects FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON identity.subjects TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_own_account ON identity.subjects TO mados_app
  USING (account_id = tenancy.account_id()) WITH CHECK (account_id = tenancy.account_id());

CREATE FUNCTION identity.host_brand(p_host text)
  RETURNS TABLE (account_id uuid, brand_id uuid, kind text)
  LANGUAGE sql STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT h.account_id, h.brand_id, h.kind FROM identity.hosts h
    WHERE h.host = p_host AND h.removed_at IS NULL
  $$;

CREATE FUNCTION identity.host_client(p_host text, p_client_id text)
  RETURNS TABLE (surface text, audience text)
  LANGUAGE sql STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT c.surface, c.audience FROM identity.clients c
    JOIN identity.hosts h ON h.account_id = c.account_id AND h.brand_id = c.brand_id AND h.host = c.host
    WHERE c.host = p_host AND c.client_id = p_client_id AND h.removed_at IS NULL
  $$;

CREATE FUNCTION identity.subject_user(p_host text, p_subject text)
  RETURNS uuid
  LANGUAGE sql STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT s.user_id FROM identity.subjects s
    JOIN identity.hosts h ON h.account_id = s.account_id
    WHERE h.host = p_host AND h.removed_at IS NULL AND s.subject = p_subject
  $$;

REVOKE ALL ON FUNCTION identity.host_brand(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION identity.host_client(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION identity.subject_user(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION identity.host_brand(text) TO mados_app;
GRANT EXECUTE ON FUNCTION identity.host_client(text, text) TO mados_app;
GRANT EXECUTE ON FUNCTION identity.subject_user(text, text) TO mados_app;
