-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE ai_agent_texts (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  agent_id uuid NOT NULL,
  action_key text NOT NULL CHECK (action_key <> ''),
  contact_id uuid NOT NULL,
  phone text NOT NULL,
  chat_id uuid,
  widget_id uuid,
  replied boolean NOT NULL,
  status text NOT NULL CHECK (status IN ('sent', 'held', 'released', 'dropped')),
  body text,
  from_account_id uuid,
  message_id uuid,
  created_at timestamptz NOT NULL,
  released_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, agent_id) REFERENCES ai_agents (sub_account_id, account_id, id),
  CHECK ((chat_id IS NULL) = (widget_id IS NULL)),
  CHECK (status <> 'held' OR body IS NOT NULL)
);
CREATE INDEX ai_agent_texts_by_chat ON ai_agent_texts (sub_account_id, chat_id) WHERE chat_id IS NOT NULL;
CREATE INDEX ai_agent_texts_by_widget ON ai_agent_texts (sub_account_id, widget_id, created_at) WHERE widget_id IS NOT NULL;
CREATE INDEX ai_agent_texts_by_contact ON ai_agent_texts (sub_account_id, contact_id, agent_id, action_key);

ALTER TABLE ai_agent_texts ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_agent_texts FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON ai_agent_texts TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON ai_agent_texts TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT, UPDATE ON ai_agent_texts TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.ai_agent_texts', 'moves', 'The numbers a chat texted, and texts held for a person, go with the agent and its Contacts.');
