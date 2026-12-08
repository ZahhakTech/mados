-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE sites_blocks (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  kind text NOT NULL CHECK (kind IN ('global', 'saved')),
  component jsonb NOT NULL CHECK (jsonb_typeof(component) = 'object'),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, id)
);
CREATE INDEX sites_blocks_by_name ON sites_blocks (sub_account_id, lower(name)) WHERE deleted_at IS NULL;

ALTER TABLE sites_blocks ENABLE ROW LEVEL SECURITY;
ALTER TABLE sites_blocks FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON sites_blocks TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON sites_blocks TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT, UPDATE ON sites_blocks TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.sites_blocks', 'moves', 'A Sub-account''s blocks go with it.');
