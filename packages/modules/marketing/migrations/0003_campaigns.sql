-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE social_accounts (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  network text NOT NULL CHECK (network ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  kind text NOT NULL CHECK (kind IN ('page', 'profile', 'business-profile', 'short-video')),
  name text NOT NULL CHECK (btrim(name) <> ''),
  external_ref text NOT NULL CHECK (btrim(external_ref) <> ''),
  status text NOT NULL CHECK (status IN ('connected', 'needs-reconnect', 'disconnected')),
  status_reason text,
  token_secret_id uuid,
  own_credentials boolean NOT NULL DEFAULT false,
  connected_by text NOT NULL,
  connected_at timestamptz NOT NULL DEFAULT now(),
  invite_id uuid,
  synced_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  UNIQUE (sub_account_id, account_id, network, external_ref),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id),
  FOREIGN KEY (sub_account_id, account_id, token_secret_id) REFERENCES secrets.secrets (sub_account_id, account_id, id),
  CHECK (status <> 'connected' OR token_secret_id IS NOT NULL)
);

CREATE TABLE social_account_groups (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  name text NOT NULL CHECK (btrim(name) <> ''),
  account_ids uuid[] NOT NULL DEFAULT '{}',
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);
CREATE UNIQUE INDEX social_account_groups_name ON social_account_groups (sub_account_id, account_id, lower(name)) WHERE deleted_at IS NULL;

CREATE TABLE campaigns (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  type text NOT NULL CHECK (type IN ('social', 'email', 'ad', 'profile-post')),
  name text NOT NULL DEFAULT '',
  status text NOT NULL CHECK (status IN ('draft', 'waiting-approval', 'scheduled', 'publishing', 'published', 'partly-published', 'failed', 'sending', 'sent', 'paused', 'cancelled', 'removed')),
  scheduled_at timestamptz,
  ends_at timestamptz,
  content jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(content) = 'object'),
  content_version integer NOT NULL DEFAULT 1 CHECK (content_version > 0),
  account_ids uuid[] NOT NULL DEFAULT '{}',
  tags text[] NOT NULL DEFAULT '{}',
  notes text NOT NULL DEFAULT '',
  approval text NOT NULL DEFAULT 'none' CHECK (approval IN ('none', 'requested', 'approved', 'rejected')),
  approved_version integer,
  approval_comment text,
  series_id uuid,
  template_id uuid,
  outside boolean NOT NULL DEFAULT false,
  external_id text,
  figures jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(figures) = 'object'),
  created_by text NOT NULL,
  published_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);
CREATE INDEX campaigns_by_time ON campaigns (sub_account_id, coalesce(scheduled_at, published_at, created_at)) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX campaigns_outside ON campaigns (sub_account_id, account_id, external_id) WHERE outside AND external_id IS NOT NULL;

CREATE TABLE campaign_targets (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  campaign_id uuid NOT NULL,
  social_account_id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('pending', 'queued', 'waiting-reconnect', 'published', 'failed', 'unknown', 'removed', 'cancelled')),
  reason text,
  external_id text,
  url text,
  published_at timestamptz,
  figures jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(figures) = 'object'),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  UNIQUE (sub_account_id, account_id, campaign_id, social_account_id),
  FOREIGN KEY (sub_account_id, account_id, campaign_id) REFERENCES campaigns (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, social_account_id) REFERENCES social_accounts (sub_account_id, account_id, id)
);
CREATE INDEX campaign_targets_external ON campaign_targets (sub_account_id, social_account_id, external_id) WHERE external_id IS NOT NULL;

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['social_accounts', 'social_account_groups', 'campaigns', 'campaign_targets'] LOOP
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

GRANT SELECT, INSERT, UPDATE ON social_accounts, social_account_groups, campaigns, campaign_targets TO mados_app;

INSERT INTO engine.due_tools (tool, why, planned_by) VALUES
  ('social-accounts.sync', 'A connected social account''s posts read again: posts made on the network, their figures and removals.', '{social-accounts.connect}');

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.social_accounts', 'moves', 'The Sub-account''s social accounts go with it.'),
  ('public.social_account_groups', 'moves', 'The Sub-account''s account groups go with it.'),
  ('public.campaigns', 'moves', 'The Sub-account''s Campaigns go with it.'),
  ('public.campaign_targets', 'moves', 'Each Campaign''s results per account go with it.');
