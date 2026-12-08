-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE live_chat_uploads (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  channel_account_id uuid NOT NULL,
  visitor_id uuid NOT NULL,
  file_name text NOT NULL CHECK (char_length(file_name) <= 255),
  content_type text NOT NULL CHECK (char_length(content_type) <= 200),
  content bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, channel_account_id) REFERENCES channel_accounts (sub_account_id, account_id, id)
);
CREATE INDEX live_chat_uploads_by_visitor ON live_chat_uploads (sub_account_id, account_id, visitor_id, created_at);
ALTER TABLE live_chat_uploads ENABLE ROW LEVEL SECURITY;
ALTER TABLE live_chat_uploads FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON live_chat_uploads TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON live_chat_uploads TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT, DELETE ON live_chat_uploads TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.live_chat_uploads', 'moves', 'A visitor''s files waiting to be sent go with their chat.');
