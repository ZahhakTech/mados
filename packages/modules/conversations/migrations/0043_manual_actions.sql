-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE conversation_manual_actions (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  contact_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('call', 'sms')),
  message text CHECK (message IS NULL OR char_length(message) <= 10000),
  assignee_id uuid,
  workflow_id uuid,
  workflow_name text CHECK (workflow_name IS NULL OR char_length(workflow_name) <= 300),
  enrollment_id uuid,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'skipped')),
  done_by uuid,
  done_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);
CREATE INDEX conversation_manual_actions_queue ON conversation_manual_actions (sub_account_id, account_id, status, created_at, id) WHERE deleted_at IS NULL;
ALTER TABLE conversation_manual_actions ENABLE ROW LEVEL SECURITY;
ALTER TABLE conversation_manual_actions FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON conversation_manual_actions TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON conversation_manual_actions TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT, UPDATE ON conversation_manual_actions TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.conversation_manual_actions', 'moves', 'The Sub-account''s queued calls and texts to do by hand go with its conversations.');
