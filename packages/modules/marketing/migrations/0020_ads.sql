-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE ad_accounts (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  network text NOT NULL CHECK (network ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  name text NOT NULL CHECK (btrim(name) <> ''),
  external_ref text NOT NULL CHECK (btrim(external_ref) <> ''),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  time_zone text NOT NULL,
  pages jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(pages) = 'array'),
  default_page_ref text,
  status text NOT NULL CHECK (status IN ('connected', 'needs-reconnect', 'disconnected')),
  status_reason text,
  token_secret_id uuid,
  own_credentials boolean NOT NULL DEFAULT false,
  connected_by text NOT NULL,
  connected_at timestamptz NOT NULL DEFAULT now(),
  synced_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  UNIQUE (sub_account_id, account_id, network, external_ref),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id),
  FOREIGN KEY (sub_account_id, account_id, token_secret_id) REFERENCES secrets.secrets (sub_account_id, account_id, id),
  CHECK (status <> 'connected' OR token_secret_id IS NOT NULL)
);

CREATE TABLE ads (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  ad_account_id uuid NOT NULL,
  external_ref text,
  delivery text NOT NULL DEFAULT 'draft' CHECK (delivery IN ('draft', 'in-review', 'active', 'paused', 'rejected', 'ended')),
  delivery_reason text,
  synced jsonb,
  changed_here jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(changed_here) = 'object'),
  conflict jsonb,
  lead_form_ref text,
  figures jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(figures) = 'object'),
  synced_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, id) REFERENCES campaigns (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, ad_account_id) REFERENCES ad_accounts (sub_account_id, account_id, id)
);
CREATE UNIQUE INDEX ads_external ON ads (sub_account_id, account_id, ad_account_id, external_ref) WHERE external_ref IS NOT NULL;

CREATE TABLE ad_days (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  ad_id uuid NOT NULL,
  day date NOT NULL,
  spend_micros bigint NOT NULL DEFAULT 0 CHECK (spend_micros >= 0),
  impressions bigint NOT NULL DEFAULT 0 CHECK (impressions >= 0),
  clicks bigint NOT NULL DEFAULT 0 CHECK (clicks >= 0),
  results bigint NOT NULL DEFAULT 0 CHECK (results >= 0),
  PRIMARY KEY (sub_account_id, account_id, ad_id, day),
  FOREIGN KEY (sub_account_id, account_id, ad_id) REFERENCES ads (sub_account_id, account_id, id)
);

CREATE TABLE ad_audiences (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  ad_account_id uuid NOT NULL,
  name text NOT NULL CHECK (btrim(name) <> ''),
  smart_list_id uuid NOT NULL,
  external_ref text,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'ready', 'failed')),
  status_reason text,
  size integer NOT NULL DEFAULT 0 CHECK (size >= 0),
  lookalike jsonb,
  synced_at timestamptz,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, ad_account_id) REFERENCES ad_accounts (sub_account_id, account_id, id)
);
CREATE UNIQUE INDEX ad_audiences_name ON ad_audiences (sub_account_id, account_id, ad_account_id, lower(name)) WHERE deleted_at IS NULL;

CREATE TABLE ad_audience_members (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  audience_id uuid NOT NULL,
  contact_id uuid NOT NULL,
  email_sha256 text,
  phone_sha256 text,
  left_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, audience_id, contact_id),
  FOREIGN KEY (sub_account_id, account_id, audience_id) REFERENCES ad_audiences (sub_account_id, account_id, id)
);
CREATE INDEX ad_audience_members_contact ON ad_audience_members (sub_account_id, account_id, contact_id);

CREATE TABLE ad_conversion_settings (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  ad_account_id uuid NOT NULL,
  events text[] NOT NULL DEFAULT '{}',
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  UNIQUE (sub_account_id, account_id, ad_account_id),
  FOREIGN KEY (sub_account_id, account_id, ad_account_id) REFERENCES ad_accounts (sub_account_id, account_id, id)
);

CREATE TABLE ad_conversions (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  ad_account_id uuid NOT NULL,
  event_id text NOT NULL CHECK (length(event_id) BETWEEN 1 AND 300),
  name text NOT NULL,
  contact_id uuid,
  happened_at timestamptz NOT NULL,
  value_micros bigint,
  currency text,
  click_id text,
  status text NOT NULL CHECK (status IN ('sent', 'rejected', 'retrying', 'failed', 'skipped')),
  reason text,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  UNIQUE (sub_account_id, account_id, ad_account_id, event_id),
  FOREIGN KEY (sub_account_id, account_id, ad_account_id) REFERENCES ad_accounts (sub_account_id, account_id, id)
);

CREATE TABLE ad_lead_forms (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  ad_account_id uuid NOT NULL,
  ad_id uuid,
  external_ref text NOT NULL,
  name text NOT NULL DEFAULT '',
  mapping jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(mapping) = 'object'),
  consent_wording text,
  read_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  UNIQUE (sub_account_id, account_id, ad_account_id, external_ref),
  FOREIGN KEY (sub_account_id, account_id, ad_account_id) REFERENCES ad_accounts (sub_account_id, account_id, id)
);

CREATE TABLE ad_leads (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  form_id uuid NOT NULL,
  external_ref text NOT NULL,
  contact_id uuid,
  status text NOT NULL CHECK (status IN ('added', 'rejected')),
  reason text,
  answers jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(answers) = 'object'),
  answered_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, id),
  UNIQUE (sub_account_id, account_id, form_id, external_ref),
  FOREIGN KEY (sub_account_id, account_id, form_id) REFERENCES ad_lead_forms (sub_account_id, account_id, id)
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['ad_accounts', 'ads', 'ad_days', 'ad_audiences', 'ad_audience_members', 'ad_conversion_settings', 'ad_conversions', 'ad_lead_forms', 'ad_leads'] LOOP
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

GRANT SELECT, INSERT, UPDATE ON ad_accounts, ads, ad_days, ad_audiences, ad_audience_members, ad_conversion_settings, ad_conversions, ad_lead_forms, ad_leads TO mados_app;

INSERT INTO engine.due_tools (tool, why, planned_by) VALUES
  ('ad-accounts.sync', 'An ad account''s ads and their figures read from the network every hour: ads made there appear here, and spend reaches Metrics.', '{ad-accounts.connect}'),
  ('ad-audiences.refresh', 'An ad audience sent again every day as its smart list stands.', '{ad-audiences.create}'),
  ('ad-conversions.retry', 'A conversion the network timed out on, sent again with the same event id.', '{ad-conversions.send}'),
  ('ad-leads.check', 'An ad account''s lead forms read every minute: each new answer becomes a Contact.', '{ads.publish,ads.sync,ad-accounts.sync}');

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.ad_accounts', 'moves', 'The Sub-account''s ad accounts go with it.'),
  ('public.ads', 'moves', 'The Sub-account''s ads go with it.'),
  ('public.ad_days', 'moves', 'Each ad''s daily figures go with it.'),
  ('public.ad_audiences', 'moves', 'The Sub-account''s ad audiences go with it.'),
  ('public.ad_audience_members', 'moves', 'Who each audience last held goes with it.'),
  ('public.ad_conversion_settings', 'moves', 'Which events go back as conversions goes with the Sub-account.'),
  ('public.ad_conversions', 'moves', 'The conversions sent go with the Sub-account.'),
  ('public.ad_lead_forms', 'moves', 'Its ads'' lead forms go with the Sub-account.'),
  ('public.ad_leads', 'moves', 'The lead form answers go with the Sub-account.');
