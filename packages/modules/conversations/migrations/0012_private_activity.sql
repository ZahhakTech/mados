-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE conversation_private_activity (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  user_id uuid NOT NULL,
  at timestamptz NOT NULL,
  PRIMARY KEY (sub_account_id, account_id, conversation_id, user_id),
  FOREIGN KEY (sub_account_id, account_id, conversation_id) REFERENCES conversations (sub_account_id, account_id, id) ON DELETE CASCADE,
  FOREIGN KEY (account_id, user_id) REFERENCES users (account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);
CREATE INDEX conversation_private_activity_by_user ON conversation_private_activity (sub_account_id, account_id, user_id, at DESC, conversation_id DESC);

ALTER TABLE conversation_private_activity ENABLE ROW LEVEL SECURITY;
ALTER TABLE conversation_private_activity FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON conversation_private_activity TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON conversation_private_activity TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT, UPDATE ON conversation_private_activity TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.conversation_private_activity', 'moves', 'The Sub-account''s Channels, conversations, messages, tickets, snippets and templates go with it.');

ALTER TABLE messages ADD COLUMN taken_at timestamptz;
