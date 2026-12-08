-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE channel_accounts ADD COLUMN widget jsonb CHECK (widget IS NULL OR jsonb_typeof(widget) = 'object');

ALTER TABLE live_chat_visitors ADD COLUMN host text CHECK (host IS NULL OR char_length(host) <= 253);
ALTER TABLE live_chat_visitors ADD COLUMN away_at timestamptz;
ALTER TABLE live_chat_visitors ADD COLUMN first_message_at timestamptz;
ALTER TABLE live_chat_visitors ADD COLUMN first_reply_at timestamptz;
ALTER TABLE live_chat_visitors ADD COLUMN first_reply_by text CHECK (first_reply_by IS NULL OR first_reply_by IN ('person', 'agent'));
CREATE INDEX live_chat_visitors_by_first_message ON live_chat_visitors (sub_account_id, account_id, channel_account_id, (coalesce(first_message_at, created_at)));

CREATE TABLE live_chat_opens (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  channel_account_id uuid NOT NULL,
  at timestamptz NOT NULL,
  host text CHECK (host IS NULL OR char_length(host) <= 253),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, channel_account_id) REFERENCES channel_accounts (sub_account_id, account_id, id)
);
CREATE INDEX live_chat_opens_by_widget ON live_chat_opens (sub_account_id, account_id, channel_account_id, at);
ALTER TABLE live_chat_opens ENABLE ROW LEVEL SECURITY;
ALTER TABLE live_chat_opens FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON live_chat_opens TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON live_chat_opens TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT ON live_chat_opens TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.live_chat_opens', 'moves', 'The figures of the Sub-account''s chat widgets go with them.');
