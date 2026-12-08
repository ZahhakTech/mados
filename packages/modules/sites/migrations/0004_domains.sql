-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE sites_domains (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  project_id uuid NOT NULL,
  host text NOT NULL CHECK (host = lower(host) AND host ~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$'),
  status text NOT NULL CHECK (status IN ('pending', 'verified', 'suspended', 'removed')),
  challenge text NOT NULL,
  root_mode text CHECK (root_mode IS NULL OR root_mode IN ('flatten', 'redirect-to-www')),
  certificate text CHECK (certificate IS NULL OR certificate IN ('pending', 'issued')),
  suspended_reason text,
  deleted_at timestamptz,
  CHECK ((status = 'removed') = (deleted_at IS NOT NULL)),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, project_id) REFERENCES sites_projects (sub_account_id, account_id, id)
);
CREATE UNIQUE INDEX sites_domains_one_holder ON sites_domains (host) WHERE status IN ('pending', 'verified', 'suspended');
CREATE INDEX sites_domains_by_project ON sites_domains (sub_account_id, project_id);

ALTER TABLE sites_domains ENABLE ROW LEVEL SECURITY;
ALTER TABLE sites_domains FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON sites_domains TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON sites_domains TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT, UPDATE ON sites_domains TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.sites_domains', 'moves', 'The domains of the projects that move go with them.');
