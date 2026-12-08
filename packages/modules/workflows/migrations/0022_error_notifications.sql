-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE workflow_error_notifications (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  enabled boolean NOT NULL DEFAULT false,
  admins boolean NOT NULL DEFAULT true,
  user_ids uuid[] NOT NULL DEFAULT '{}',
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);

ALTER TABLE workflow_error_notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE workflow_error_notifications FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON workflow_error_notifications TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON workflow_error_notifications TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT, UPDATE ON workflow_error_notifications TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.workflow_error_notifications', 'moves', 'Who is told when the Sub-account''s workflows fail goes with it.')
ON CONFLICT (relation) DO UPDATE SET rule = EXCLUDED.rule, why = EXCLUDED.why;
