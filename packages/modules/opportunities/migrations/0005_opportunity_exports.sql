-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE opportunity_exports (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('queued', 'running', 'finished')),
  count integer NOT NULL CHECK (count >= 0),
  columns jsonb NOT NULL CHECK (jsonb_typeof(columns) = 'array'),
  selection jsonb NOT NULL,
  file_id uuid,
  created_by_kind text NOT NULL,
  created_by_id text NOT NULL,
  created_for uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);

ALTER TABLE opportunity_exports ENABLE ROW LEVEL SECURITY;
ALTER TABLE opportunity_exports FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON opportunity_exports TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON opportunity_exports TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));

GRANT SELECT, INSERT ON opportunity_exports TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.opportunity_exports', 'moves', 'The Sub-account''s pipelines, Opportunities, cards, imports, exports and settings go with it.');
