-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE identity.mcp_clients (
  account_id uuid NOT NULL,
  host text NOT NULL,
  client_id text NOT NULL CHECK (btrim(client_id) <> '' AND length(client_id) <= 2000),
  name text NOT NULL CHECK (length(name) <= 200),
  redirect_uris text[] NOT NULL CHECK (cardinality(redirect_uris) BETWEEN 1 AND 10),
  registered boolean NOT NULL,
  service_client_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  used_at timestamptz,
  PRIMARY KEY (account_id, host, client_id)
);
CREATE UNIQUE INDEX mcp_clients_by_service ON identity.mcp_clients (service_client_id) WHERE service_client_id IS NOT NULL;
ALTER TABLE identity.mcp_clients ENABLE ROW LEVEL SECURITY;
ALTER TABLE identity.mcp_clients FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON identity.mcp_clients TO mados_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON identity.mcp_clients FROM PUBLIC;
