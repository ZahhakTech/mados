-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE channel_accounts (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  channel text NOT NULL CHECK (channel ~ '^([a-z-]+|provider:[0-9a-f-]{36})$'),
  name text NOT NULL CHECK (btrim(name) <> '' AND char_length(name) <= 200),
  address text,
  external_id text,
  status text NOT NULL DEFAULT 'healthy' CHECK (status IN ('healthy', 'failing', 'revoked', 'disconnected')),
  status_reason text,
  abilities text[] NOT NULL DEFAULT '{}',
  display_name text,
  quality jsonb CHECK (quality IS NULL OR jsonb_typeof(quality) = 'object'),
  provider_id uuid,
  connected_at timestamptz NOT NULL DEFAULT now(),
  disconnected_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);
CREATE INDEX channel_accounts_by_channel ON channel_accounts (sub_account_id, channel);

CREATE TABLE channel_providers (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  name text NOT NULL CHECK (btrim(name) <> ''),
  webhook_url text NOT NULL,
  abilities text[] NOT NULL DEFAULT '{}',
  app_id text NOT NULL,
  channel_account_id uuid NOT NULL,
  signing_secret text NOT NULL,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, channel_account_id) REFERENCES channel_accounts (sub_account_id, account_id, id)
);

CREATE TABLE conversations (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  contact_id uuid NOT NULL,
  channel text NOT NULL,
  channel_account_id uuid,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'snoozed', 'closed', 'spam')),
  status_before_spam text CHECK (status_before_spam IN ('open', 'snoozed', 'closed')),
  snoozed_until timestamptz,
  starred boolean NOT NULL DEFAULT false,
  unread_count integer NOT NULL DEFAULT 0 CHECK (unread_count >= 0),
  assignee_id uuid,
  last_message_id uuid,
  last_activity_at timestamptz NOT NULL DEFAULT now(),
  contact_verified boolean NOT NULL DEFAULT true,
  also_matched_contact_ids uuid[] NOT NULL DEFAULT '{}',
  awaiting_reply_since timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, contact_id) REFERENCES records (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, channel_account_id) REFERENCES channel_accounts (sub_account_id, account_id, id),
  FOREIGN KEY (account_id, assignee_id) REFERENCES users (account_id, id)
);
CREATE INDEX conversations_by_activity ON conversations (sub_account_id, last_activity_at DESC, id DESC);
CREATE INDEX conversations_by_contact ON conversations (sub_account_id, contact_id, last_activity_at DESC);

CREATE TABLE messages (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  contact_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('message', 'comment', 'call', 'voicemail')),
  direction text NOT NULL CHECK (direction IN ('inbound', 'outbound', 'internal')),
  channel text NOT NULL,
  channel_account_id uuid,
  from_address text,
  to_addresses text[] NOT NULL DEFAULT '{}',
  cc text[] NOT NULL DEFAULT '{}',
  bcc text[] NOT NULL DEFAULT '{}',
  subject text,
  body text NOT NULL DEFAULT '',
  html text,
  status text NOT NULL CHECK (status IN ('scheduled', 'queued', 'sent', 'delivered', 'read', 'undelivered', 'failed', 'blocked', 'cancelled', 'received')),
  status_detail text,
  status_history jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(status_history) = 'array'),
  reply_to text,
  mailbox_id uuid,
  purpose text,
  at timestamptz NOT NULL DEFAULT now(),
  scheduled_for timestamptz,
  author_kind text,
  author_id text,
  written_by_ai boolean NOT NULL DEFAULT false,
  ai_info jsonb,
  social_comment jsonb CHECK (social_comment IS NULL OR jsonb_typeof(social_comment) = 'object'),
  in_reply_to jsonb,
  provider_tag text,
  call jsonb,
  ticket_id uuid,
  template_id uuid,
  variables jsonb,
  attachment_ids uuid[] NOT NULL DEFAULT '{}',
  mention_ids uuid[] NOT NULL DEFAULT '{}',
  unreached_mention_ids uuid[] NOT NULL DEFAULT '{}',
  external_id text,
  provider_id text,
  reply_kind text CHECK (reply_kind IN ('public', 'private')),
  edited_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, conversation_id) REFERENCES conversations (sub_account_id, account_id, id)
);
CREATE INDEX messages_by_conversation ON messages (sub_account_id, conversation_id, at, id);
CREATE UNIQUE INDEX messages_inbound_once ON messages (sub_account_id, account_id, channel_account_id, external_id) WHERE external_id IS NOT NULL;
CREATE INDEX messages_by_provider_id ON messages (sub_account_id, provider_id) WHERE provider_id IS NOT NULL;

CREATE TABLE message_attachments (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  message_id uuid,
  file_name text NOT NULL,
  content_type text NOT NULL,
  size_bytes integer NOT NULL CHECK (size_bytes >= 0),
  content bytea,
  file_id uuid,
  blocked boolean NOT NULL DEFAULT false,
  uploaded_by_kind text NOT NULL,
  uploaded_by_id text NOT NULL,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, conversation_id) REFERENCES conversations (sub_account_id, account_id, id)
);

CREATE TABLE conversation_drafts (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  user_id uuid NOT NULL,
  body text NOT NULL DEFAULT '',
  saved_at timestamptz NOT NULL DEFAULT now(),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  deleted_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, id),
  UNIQUE (sub_account_id, account_id, conversation_id, user_id),
  FOREIGN KEY (sub_account_id, account_id, conversation_id) REFERENCES conversations (sub_account_id, account_id, id),
  FOREIGN KEY (account_id, user_id) REFERENCES users (account_id, id)
);

CREATE TABLE conversation_typing (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  principal_kind text NOT NULL,
  principal_id text NOT NULL,
  until timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  UNIQUE (sub_account_id, account_id, conversation_id, principal_kind, principal_id),
  FOREIGN KEY (sub_account_id, account_id, conversation_id) REFERENCES conversations (sub_account_id, account_id, id)
);

CREATE TABLE conversation_views (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  owner_id uuid NOT NULL,
  name text NOT NULL CHECK (btrim(name) <> '' AND char_length(name) <= 200),
  filter jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(filter) = 'object'),
  shared_with jsonb NOT NULL DEFAULT '"nobody"',
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (account_id, owner_id) REFERENCES users (account_id, id)
);
CREATE UNIQUE INDEX conversation_views_name ON conversation_views (sub_account_id, account_id, owner_id, lower(name)) WHERE deleted_at IS NULL;

CREATE TABLE conversation_snippets (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  name text NOT NULL CHECK (btrim(name) <> '' AND char_length(name) <= 200),
  body text NOT NULL CHECK (body <> ''),
  folder text,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);
CREATE UNIQUE INDEX conversation_snippets_name ON conversation_snippets (sub_account_id, account_id, lower(name)) WHERE deleted_at IS NULL;

CREATE TABLE tickets (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  kind text NOT NULL DEFAULT 'ticket' CHECK (kind = 'ticket'),
  conversation_id uuid NOT NULL,
  contact_id uuid NOT NULL,
  subject text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'waiting', 'solved', 'closed')),
  priority text NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
  assignee_id uuid,
  links jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(links) = 'array'),
  response_due_at timestamptz,
  response_at timestamptz,
  resolution_due_at timestamptz,
  resolution_at timestamptz,
  waiting_since timestamptz,
  solved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, kind, id) REFERENCES records (sub_account_id, account_id, kind, id),
  FOREIGN KEY (sub_account_id, account_id, conversation_id) REFERENCES conversations (sub_account_id, account_id, id),
  FOREIGN KEY (account_id, assignee_id) REFERENCES users (account_id, id)
);
CREATE INDEX tickets_by_conversation ON tickets (sub_account_id, conversation_id);

CREATE TABLE sla_policies (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  conversation_response_minutes integer CHECK (conversation_response_minutes > 0),
  tickets jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(tickets) = 'array'),
  hours jsonb NOT NULL CHECK (jsonb_typeof(hours) = 'object'),
  warn_minutes integer NOT NULL DEFAULT 15 CHECK (warn_minutes > 0),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  deleted_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id),
  UNIQUE (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);

CREATE TABLE whatsapp_templates (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  channel_account_id uuid NOT NULL,
  name text NOT NULL CHECK (name ~ '^[a-z0-9_]+$'),
  category text NOT NULL CHECK (category IN ('utility', 'marketing', 'authentication')),
  language text NOT NULL DEFAULT 'en',
  status text NOT NULL CHECK (status IN ('draft', 'pending', 'approved', 'rejected', 'paused')),
  rejection_reason text,
  category_changed boolean NOT NULL DEFAULT false,
  header jsonb,
  body text NOT NULL CHECK (body <> ''),
  variables jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(variables) = 'array'),
  buttons jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(buttons) = 'array'),
  cards jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(cards) = 'array'),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, channel_account_id) REFERENCES channel_accounts (sub_account_id, account_id, id)
);
CREATE UNIQUE INDEX whatsapp_templates_name ON whatsapp_templates (sub_account_id, account_id, channel_account_id, name, language) WHERE deleted_at IS NULL;

CREATE TABLE channel_handles (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  channel_account_id uuid NOT NULL,
  handle text NOT NULL,
  contact_id uuid NOT NULL,
  verified boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, channel_account_id, handle),
  FOREIGN KEY (sub_account_id, account_id, channel_account_id) REFERENCES channel_accounts (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, contact_id) REFERENCES records (sub_account_id, account_id, id)
);

CREATE TABLE message_dispatches (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  message_id uuid NOT NULL,
  ref text NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'sending', 'sent', 'refused', 'uncertain', 'cancelled', 'blocked')),
  due_at timestamptz NOT NULL DEFAULT now(),
  principal_kind text NOT NULL,
  principal_id text NOT NULL,
  on_behalf_of uuid,
  claimed_at timestamptz,
  settled_at timestamptz,
  outcome text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, message_id),
  FOREIGN KEY (sub_account_id, account_id, message_id) REFERENCES messages (sub_account_id, account_id, id)
);
CREATE INDEX message_dispatches_due ON message_dispatches (due_at) WHERE state = 'pending';
CREATE INDEX message_dispatches_uncertain ON message_dispatches (claimed_at) WHERE state IN ('sending', 'uncertain');

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'channel_accounts', 'channel_providers', 'conversations', 'messages', 'message_attachments', 'conversation_drafts',
    'conversation_typing', 'conversation_views', 'conversation_snippets', 'tickets', 'sla_policies', 'whatsapp_templates',
    'channel_handles', 'message_dispatches'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY migrator_all ON %I TO mados_migrator USING (true) WITH CHECK (true)', t);
    EXECUTE format(
      'CREATE POLICY app_in_scope ON %I TO mados_app
         USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
         WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))',
      t);
  END LOOP;
END
$$;

GRANT SELECT, INSERT, UPDATE ON channel_accounts, channel_providers, conversations, messages, message_attachments, conversation_drafts,
  conversation_typing, conversation_views, conversation_snippets, tickets, sla_policies, whatsapp_templates, channel_handles,
  message_dispatches TO mados_app;
