-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE conversation_exports (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  file_id uuid NOT NULL,
  format text NOT NULL CHECK (format IN ('pdf', 'csv')),
  holds jsonb NOT NULL CHECK (jsonb_typeof(holds) = 'object'),
  created_by_kind text NOT NULL,
  created_by_id text NOT NULL,
  created_for uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);

ALTER TABLE conversation_exports ENABLE ROW LEVEL SECURITY;
ALTER TABLE conversation_exports FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON conversation_exports TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON conversation_exports TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT ON conversation_exports TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.conversation_exports', 'moves', 'The Sub-account''s exports of conversations go with it, as their files do.');
