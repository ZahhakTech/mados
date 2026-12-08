-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE identity.mcp_sign_ins (
  id text PRIMARY KEY CHECK (length(id) <= 64),
  host text NOT NULL,
  client_id text NOT NULL CHECK (length(client_id) <= 2000),
  redirect_uri text NOT NULL CHECK (length(redirect_uri) <= 2000),
  auth_request text CHECK (length(auth_request) <= 200),
  code_sha256 text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX mcp_sign_ins_by_code ON identity.mcp_sign_ins (code_sha256) WHERE code_sha256 IS NOT NULL;
CREATE INDEX mcp_sign_ins_by_auth_request ON identity.mcp_sign_ins (auth_request) WHERE auth_request IS NOT NULL;
CREATE INDEX mcp_sign_ins_by_host ON identity.mcp_sign_ins (host, created_at);
ALTER TABLE identity.mcp_sign_ins ENABLE ROW LEVEL SECURITY;
ALTER TABLE identity.mcp_sign_ins FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON identity.mcp_sign_ins TO mados_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON identity.mcp_sign_ins FROM PUBLIC;
