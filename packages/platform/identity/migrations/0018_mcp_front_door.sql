-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE identity.front_clients (
  client_id text PRIMARY KEY CHECK (btrim(client_id) <> '' AND length(client_id) <= 2000),
  name text NOT NULL CHECK (length(name) <= 200),
  redirect_uris text[] NOT NULL CHECK (cardinality(redirect_uris) BETWEEN 1 AND 10),
  registered boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  used_at timestamptz
);
ALTER TABLE identity.front_clients ENABLE ROW LEVEL SECURITY;
ALTER TABLE identity.front_clients FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON identity.front_clients TO mados_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON identity.front_clients FROM PUBLIC;
CREATE TABLE identity.front_requests (
  id text PRIMARY KEY CHECK (length(id) <= 64),
  client_id text NOT NULL CHECK (length(client_id) <= 2000),
  redirect_uri text NOT NULL CHECK (length(redirect_uri) <= 2000),
  client_state text CHECK (length(client_state) <= 2000),
  code_challenge text NOT NULL CHECK (length(code_challenge) BETWEEN 43 AND 128),
  resource text NOT NULL CHECK (length(resource) <= 2000),
  browser_sha256 text NOT NULL,
  host text,
  account_id uuid,
  brand_id uuid,
  upstream_verifier text,
  user_id uuid,
  grant_id uuid,
  code_sha256 text,
  approved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX front_requests_by_code ON identity.front_requests (code_sha256) WHERE code_sha256 IS NOT NULL;
CREATE INDEX front_requests_by_age ON identity.front_requests (created_at);
ALTER TABLE identity.front_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE identity.front_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON identity.front_requests TO mados_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON identity.front_requests FROM PUBLIC;
CREATE TABLE identity.front_tokens (
  token_sha256 text PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('access', 'refresh')),
  family text NOT NULL,
  client_id text NOT NULL,
  resource text NOT NULL,
  host text NOT NULL,
  account_id uuid NOT NULL,
  brand_id uuid NOT NULL,
  user_id uuid NOT NULL,
  grant_id uuid NOT NULL,
  signed_in_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX front_tokens_by_family ON identity.front_tokens (family);
CREATE INDEX front_tokens_by_expiry ON identity.front_tokens (expires_at);
ALTER TABLE identity.front_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE identity.front_tokens FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON identity.front_tokens TO mados_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON identity.front_tokens FROM PUBLIC;
ALTER TABLE identity.mcp_clients ADD COLUMN front_client_id text;
CREATE UNIQUE INDEX mcp_clients_by_front ON identity.mcp_clients (account_id, host, front_client_id) WHERE front_client_id IS NOT NULL;
ALTER TABLE identity.mcp_sign_ins ADD COLUMN client_state text CHECK (length(client_state) <= 2000);
