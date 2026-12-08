-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE channel_accounts ADD COLUMN key_secret_id uuid;
ALTER TABLE channel_accounts
  ADD CONSTRAINT channel_accounts_key_secret FOREIGN KEY (sub_account_id, account_id, key_secret_id)
    REFERENCES secrets.secrets (sub_account_id, account_id, id);
ALTER TABLE channel_accounts ADD COLUMN business_app boolean NOT NULL DEFAULT false;
ALTER TABLE channel_accounts ADD COLUMN waiting_reason text;
ALTER TABLE channel_accounts ADD COLUMN waiting_until timestamptz;
ALTER TABLE channel_accounts ADD COLUMN refused_send_at timestamptz;

CREATE TABLE live_chat_visitors (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  channel_account_id uuid NOT NULL,
  token_hash text NOT NULL CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  handle text NOT NULL,
  name text,
  email text,
  phone text,
  burst_started_at timestamptz NOT NULL DEFAULT now(),
  burst_count integer NOT NULL DEFAULT 0 CHECK (burst_count >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, id),
  UNIQUE (sub_account_id, account_id, channel_account_id, token_hash),
  FOREIGN KEY (sub_account_id, account_id, channel_account_id) REFERENCES channel_accounts (sub_account_id, account_id, id)
);

ALTER TABLE live_chat_visitors ENABLE ROW LEVEL SECURITY;
ALTER TABLE live_chat_visitors FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON live_chat_visitors TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON live_chat_visitors TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT, UPDATE ON live_chat_visitors TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.live_chat_visitors', 'moves', 'The Sub-account''s Channels, conversations, messages, tickets, snippets and templates go with it.');
