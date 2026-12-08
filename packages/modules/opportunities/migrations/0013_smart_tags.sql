-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE opportunity_smart_tags (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  name text NOT NULL CHECK (btrim(name) <> '' AND char_length(name) <= 60),
  description text NOT NULL DEFAULT '' CHECK (char_length(description) <= 200),
  color text NOT NULL,
  pipeline_id uuid,
  filter jsonb NOT NULL CHECK (jsonb_typeof(filter) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id),
  FOREIGN KEY (sub_account_id, account_id, pipeline_id) REFERENCES pipelines (sub_account_id, account_id, id)
);

ALTER TABLE opportunity_smart_tags ENABLE ROW LEVEL SECURITY;
ALTER TABLE opportunity_smart_tags FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON opportunity_smart_tags TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON opportunity_smart_tags TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));

GRANT SELECT, INSERT, UPDATE ON opportunity_smart_tags TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.opportunity_smart_tags', 'moves', 'The Sub-account''s pipelines, Opportunities, smart tags, cards, imports, exports and settings go with it.');
