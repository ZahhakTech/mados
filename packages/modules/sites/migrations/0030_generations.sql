-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE sites_generations (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('running', 'done', 'failed', 'discarded')),
  name text NOT NULL CHECK (char_length(name) <= 200),
  state jsonb NOT NULL CHECK (jsonb_typeof(state) = 'object'),
  user_id uuid,
  project_id uuid,
  error text CHECK (error IS NULL OR char_length(error) <= 2000),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (sub_account_id, account_id, id)
);
CREATE INDEX sites_generations_by_status ON sites_generations (sub_account_id, account_id, status, created_at DESC);
ALTER TABLE sites_generations ENABLE ROW LEVEL SECURITY;
ALTER TABLE sites_generations FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON sites_generations TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON sites_generations TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT, UPDATE ON sites_generations TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.sites_generations', 'moves', 'A project being drafted with AI goes with its Sub-account, as the projects do.');

INSERT INTO engine.due_tools (tool, why, planned_by, planned_by_kinds) VALUES
  ('sites.generations.step', 'A project being drafted with AI that outlasted its request: its next steps, or the one a step that died left planned.',
   '{sites.projects.generate,sites.generations.step,sites.generations.retry}', '{}');
