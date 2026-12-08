-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE email_domains (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  domain text NOT NULL CHECK (domain = lower(domain) AND char_length(domain) BETWEEN 3 AND 253),
  reply_domain text NOT NULL,
  records jsonb NOT NULL CHECK (jsonb_typeof(records) = 'array'),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'verified', 'failing')),
  status_reason text,
  checked_at timestamptz,
  verified_at timestamptz,
  marketing_paused_at timestamptz,
  paused_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);
CREATE UNIQUE INDEX email_domains_live ON email_domains (sub_account_id, domain) WHERE deleted_at IS NULL;

CREATE TABLE email_senders (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  domain_id uuid NOT NULL,
  address text NOT NULL CHECK (address = lower(address) AND position('@' IN address) > 1),
  display_name text NOT NULL CHECK (btrim(display_name) <> ''),
  reply_to text,
  photo_url text,
  is_default boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, domain_id) REFERENCES email_domains (sub_account_id, account_id, id)
);
CREATE UNIQUE INDEX email_senders_live ON email_senders (sub_account_id, address) WHERE deleted_at IS NULL;

CREATE TABLE email_user_defaults (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  user_id uuid NOT NULL,
  sender_id uuid,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  UNIQUE (sub_account_id, account_id, user_id),
  FOREIGN KEY (account_id, user_id) REFERENCES users (account_id, id),
  FOREIGN KEY (sub_account_id, account_id, sender_id) REFERENCES email_senders (sub_account_id, account_id, id)
);

CREATE TABLE email_reply_settings (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  forward_copy_to text,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  UNIQUE (sub_account_id, account_id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);

CREATE TABLE email_validation_settings (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  enabled boolean NOT NULL DEFAULT false,
  risky text NOT NULL DEFAULT 'send' CHECK (risky IN ('send', 'skip')),
  recheck_after_days integer NOT NULL DEFAULT 90 CHECK (recheck_after_days > 0),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  UNIQUE (sub_account_id, account_id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);

CREATE TABLE email_validations (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  address text NOT NULL CHECK (address = lower(address)),
  result text NOT NULL CHECK (result IN ('valid', 'invalid', 'risky', 'unknown')),
  checked_at timestamptz NOT NULL DEFAULT now(),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  UNIQUE (sub_account_id, account_id, address),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);

CREATE TABLE email_mailboxes (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  owner_id uuid NOT NULL,
  provider text NOT NULL CHECK (provider IN ('gmail', 'outlook', 'imap')),
  address text NOT NULL CHECK (address = lower(address)),
  visibility text NOT NULL DEFAULT 'private' CHECK (visibility IN ('private', 'shared')),
  status text NOT NULL DEFAULT 'connected' CHECK (status IN ('connected', 'needs-reconnect', 'disconnected')),
  status_reason text,
  credential_ref text,
  connected_at timestamptz NOT NULL DEFAULT now(),
  disconnected_at timestamptz,
  last_sync_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (account_id, owner_id) REFERENCES users (account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);
CREATE INDEX email_mailboxes_by_owner ON email_mailboxes (sub_account_id, owner_id);

CREATE TABLE email_messages (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  message_id uuid,
  contact_id uuid,
  mailbox_id uuid,
  template_id uuid,
  from_address text NOT NULL,
  from_name text,
  to_addresses text[] NOT NULL,
  cc_addresses text[] NOT NULL DEFAULT '{}',
  subject text NOT NULL,
  html text,
  text text,
  attachments jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(attachments) = 'array'),
  headers jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(headers) = 'object'),
  purpose text NOT NULL,
  topic text,
  status text NOT NULL CHECK (status IN ('queued', 'sent', 'delivered', 'bounced', 'complained', 'blocked', 'held', 'failed')),
  block_reason text CHECK (block_reason IN ('consent', 'unsubscribed', 'suppressed', 'wallet-empty', 'invalid-address', 'health-paused', 'warm-up')),
  status_detail text,
  reply_to text,
  provider_id text,
  via text NOT NULL CHECK (via IN ('ours', 'mailbox', 'own-provider')),
  test boolean NOT NULL DEFAULT false,
  sent_at timestamptz,
  due_at timestamptz,
  delivered_at timestamptz,
  opened_at timestamptz,
  clicked_at timestamptz,
  bounce jsonb,
  validation jsonb,
  created_by_kind text NOT NULL,
  created_by_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);
CREATE INDEX email_messages_by_time ON email_messages (sub_account_id, created_at DESC, id DESC);
CREATE INDEX email_messages_by_provider_id ON email_messages (sub_account_id, provider_id) WHERE provider_id IS NOT NULL;
CREATE INDEX email_messages_by_recipient ON email_messages USING gin (to_addresses);

CREATE TABLE email_events (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  email_id uuid NOT NULL,
  type text NOT NULL CHECK (type IN ('accepted', 'delivered', 'deferred', 'bounced', 'complained', 'unsubscribed', 'opened', 'clicked')),
  at timestamptz NOT NULL,
  automated boolean NOT NULL DEFAULT false,
  bounce_kind text,
  url text,
  provider_event_id text,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, email_id) REFERENCES email_messages (sub_account_id, account_id, id)
);
CREATE INDEX email_events_by_email ON email_events (sub_account_id, email_id, at);
CREATE UNIQUE INDEX email_events_once ON email_events (sub_account_id, provider_event_id) WHERE provider_event_id IS NOT NULL;

CREATE TABLE email_suppressions (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  address text NOT NULL CHECK (address = lower(address)),
  scope text NOT NULL CHECK (scope IN ('platform', 'sending-business')),
  reason text NOT NULL CHECK (reason IN ('bounce', 'complaint', 'unsubscribe')),
  bounce_kind text,
  email_id uuid,
  at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,
  cleared_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);
CREATE INDEX email_suppressions_by_address ON email_suppressions (sub_account_id, address);
CREATE INDEX email_suppressions_platform ON email_suppressions (address) WHERE scope = 'platform' AND cleared_at IS NULL;

CREATE TABLE email_preferences (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  address text NOT NULL CHECK (address = lower(address)),
  topics text[],
  pending_since timestamptz,
  pending_topics text[],
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  UNIQUE (sub_account_id, account_id, address),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);

CREATE TABLE email_templates (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  name text NOT NULL CHECK (btrim(name) <> ''),
  subject text NOT NULL DEFAULT '',
  document jsonb NOT NULL CHECK (jsonb_typeof(document) = 'array'),
  detached_block_ids uuid[] NOT NULL DEFAULT '{}',
  uses_brand_styles boolean NOT NULL DEFAULT true,
  checks jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(checks) = 'array'),
  versions jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(versions) = 'array'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);
CREATE INDEX email_templates_by_time ON email_templates (sub_account_id, updated_at DESC, id);

CREATE TABLE email_blocks (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  name text NOT NULL CHECK (btrim(name) <> ''),
  document jsonb NOT NULL CHECK (jsonb_typeof(document) = 'array'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'email_domains', 'email_senders', 'email_user_defaults', 'email_reply_settings', 'email_validation_settings',
    'email_validations', 'email_mailboxes', 'email_messages', 'email_events', 'email_suppressions',
    'email_preferences', 'email_templates', 'email_blocks'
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

GRANT SELECT, INSERT, UPDATE ON email_domains, email_senders, email_user_defaults, email_reply_settings, email_validation_settings,
  email_validations, email_mailboxes, email_messages, email_events, email_suppressions, email_preferences, email_templates,
  email_blocks TO mados_app;

CREATE FUNCTION email_platform_suppressions(addresses text[])
  RETURNS TABLE (id uuid, address text, bounce_kind text, at timestamptz, expires_at timestamptz)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
  AS $$
    SELECT s.id, s.address, s.bounce_kind, s.at, s.expires_at FROM public.email_suppressions s
    WHERE tenancy.account_id() IS NOT NULL AND s.scope = 'platform' AND s.cleared_at IS NULL AND s.address = ANY (addresses)
    ORDER BY s.at DESC
  $$;
REVOKE ALL ON FUNCTION email_platform_suppressions(text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION email_platform_suppressions(text[]) TO mados_app;
