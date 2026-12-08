-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE sites_split_tests (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  project_id uuid NOT NULL,
  page_id uuid NOT NULL,
  variant jsonb NOT NULL CHECK (jsonb_typeof(variant) = 'array'),
  variant_html text NOT NULL,
  share_a integer NOT NULL CHECK (share_a BETWEEN 0 AND 100),
  share_b integer NOT NULL CHECK (share_b BETWEEN 0 AND 100 AND share_a + share_b = 100),
  status text NOT NULL CHECK (status IN ('running', 'ended')),
  kept text CHECK (kept IN ('a', 'b')),
  kept_build uuid,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz,
  deleted_at timestamptz,
  CHECK ((status = 'ended') = (kept IS NOT NULL)),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, project_id) REFERENCES sites_projects (sub_account_id, account_id, id)
);
CREATE UNIQUE INDEX sites_split_tests_one_running ON sites_split_tests (sub_account_id, project_id, page_id) WHERE status = 'running' AND deleted_at IS NULL;
CREATE INDEX sites_split_tests_by_project ON sites_split_tests (sub_account_id, project_id) WHERE deleted_at IS NULL;

ALTER TABLE sites_split_tests ENABLE ROW LEVEL SECURITY;
ALTER TABLE sites_split_tests FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON sites_split_tests TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON sites_split_tests TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT, UPDATE ON sites_split_tests TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.sites_split_tests', 'moves', 'A project''s split tests and their results go with it.');
