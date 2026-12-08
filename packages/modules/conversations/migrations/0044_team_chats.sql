-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE team_chats (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  member_ids uuid[] NOT NULL CHECK (cardinality(member_ids) BETWEEN 2 AND 50),
  name text CHECK (name IS NULL OR char_length(name) BETWEEN 1 AND 200),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_message_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  deleted_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);
CREATE INDEX team_chats_members ON team_chats USING gin (member_ids) WHERE deleted_at IS NULL;

CREATE TABLE team_chat_messages (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  chat_id uuid NOT NULL,
  author_id uuid NOT NULL,
  body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 10000),
  at timestamptz NOT NULL,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  deleted_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, chat_id) REFERENCES team_chats (sub_account_id, account_id, id)
);
CREATE INDEX team_chat_messages_by_chat ON team_chat_messages (sub_account_id, account_id, chat_id, at, id);

CREATE TABLE team_chat_reads (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  chat_id uuid NOT NULL,
  user_id uuid NOT NULL,
  read_at timestamptz NOT NULL,
  PRIMARY KEY (sub_account_id, account_id, chat_id, user_id),
  FOREIGN KEY (sub_account_id, account_id, chat_id) REFERENCES team_chats (sub_account_id, account_id, id)
);

ALTER TABLE team_chats ENABLE ROW LEVEL SECURITY;
ALTER TABLE team_chats FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON team_chats TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON team_chats TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT, UPDATE ON team_chats TO mados_app;

ALTER TABLE team_chat_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE team_chat_messages FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON team_chat_messages TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON team_chat_messages TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT, UPDATE ON team_chat_messages TO mados_app;

ALTER TABLE team_chat_reads ENABLE ROW LEVEL SECURITY;
ALTER TABLE team_chat_reads FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON team_chat_reads TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON team_chat_reads TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT, UPDATE ON team_chat_reads TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.team_chats', 'moves', 'The Sub-account''s internal chats go with its conversations.'),
  ('public.team_chat_messages', 'moves', 'The Sub-account''s internal chats go with its conversations.'),
  ('public.team_chat_reads', 'moves', 'The Sub-account''s internal chats go with its conversations.');
