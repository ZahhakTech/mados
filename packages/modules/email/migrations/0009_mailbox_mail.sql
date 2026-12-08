-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE email_mailbox_mail (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  mailbox_id uuid NOT NULL,
  provider_id text NOT NULL CHECK (provider_id <> '' AND length(provider_id) <= 500),
  folder text NOT NULL CHECK (folder IN ('inbox', 'sent')),
  thread_id text CHECK (length(thread_id) <= 500),
  rfc_message_id text CHECK (length(rfc_message_id) <= 1000),
  references_ids text[] NOT NULL DEFAULT '{}',
  conversation_message_id uuid,
  ours boolean NOT NULL DEFAULT false,
  at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, mailbox_id, provider_id),
  FOREIGN KEY (sub_account_id, account_id, mailbox_id) REFERENCES email_mailboxes (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);
CREATE INDEX email_mailbox_mail_by_message ON email_mailbox_mail (sub_account_id, account_id, conversation_message_id) WHERE conversation_message_id IS NOT NULL;

ALTER TABLE email_mailbox_mail ENABLE ROW LEVEL SECURITY;
ALTER TABLE email_mailbox_mail FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON email_mailbox_mail TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON email_mailbox_mail TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT, DELETE ON email_mailbox_mail TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.email_mailbox_mail', 'moves', 'The Sub-account''s sending domains, senders, mailboxes, templates, messages, events and settings go with it.');

ALTER TABLE email_mailboxes ADD COLUMN sync_backlog integer NOT NULL DEFAULT 0 CHECK (sync_backlog >= 0);

ALTER TABLE email_messages ADD COLUMN reply_thread jsonb CHECK (reply_thread IS NULL OR jsonb_typeof(reply_thread) = 'object');
