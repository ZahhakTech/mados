-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE app_backend_runs (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  project_id uuid NOT NULL,
  function_name text NOT NULL CHECK (function_name ~ '^[a-z][a-z0-9_-]{0,62}$'),
  target text NOT NULL CHECK (target IN ('preview', 'live')),
  version integer NOT NULL CHECK (version > 0),
  status text NOT NULL CHECK (status IN ('ok', 'error', 'timeout')),
  metered_ms integer NOT NULL CHECK (metered_ms >= 0),
  client_sha256 text CHECK (client_sha256 ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, project_id) REFERENCES app_backends (sub_account_id, account_id, project_id)
);
CREATE INDEX app_backend_runs_project ON app_backend_runs (sub_account_id, project_id, created_at DESC);
CREATE INDEX app_backend_runs_client ON app_backend_runs (sub_account_id, project_id, client_sha256, created_at DESC) WHERE client_sha256 IS NOT NULL;

ALTER TABLE app_backend_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE app_backend_runs FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON app_backend_runs TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON app_backend_runs TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT ON app_backend_runs TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.app_backend_runs', 'moves', 'The run history of the projects that move.');
