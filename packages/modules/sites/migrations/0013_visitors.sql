-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE sites_visitor_choices (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  project_id uuid NOT NULL,
  visitor_hash text NOT NULL CHECK (visitor_hash ~ '^[0-9a-f]{64}$'),
  choices jsonb NOT NULL CHECK (jsonb_typeof(choices) = 'object'),
  wording text NOT NULL,
  region text NOT NULL CHECK (region IN ('eu', 'uk', 'us', 'other')),
  at timestamptz NOT NULL,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, project_id) REFERENCES sites_projects (sub_account_id, account_id, id)
);
CREATE INDEX sites_visitor_choices_by_visitor ON sites_visitor_choices (sub_account_id, visitor_hash, at DESC);

CREATE TABLE sites_visits (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  project_id uuid,
  page_id text,
  host text NOT NULL,
  path text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('page-view', 'product-view', 'cart-add')),
  product_id uuid,
  at timestamptz NOT NULL,
  visit_id uuid NOT NULL,
  visitor_hash text CHECK (visitor_hash IS NULL OR visitor_hash ~ '^[0-9a-f]{64}$'),
  contact_id uuid,
  source text NOT NULL,
  campaign text,
  referrer_host text,
  device text NOT NULL,
  browser text NOT NULL,
  country text,
  region text,
  city text,
  seconds_on_page integer CHECK (seconds_on_page IS NULL OR seconds_on_page BETWEEN 0 AND 86400),
  version text,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, project_id) REFERENCES sites_projects (sub_account_id, account_id, id)
);
CREATE INDEX sites_visits_by_project ON sites_visits (sub_account_id, project_id, at);
CREATE INDEX sites_visits_by_contact ON sites_visits (sub_account_id, contact_id, at DESC) WHERE contact_id IS NOT NULL;
CREATE INDEX sites_visits_by_visitor ON sites_visits (sub_account_id, visitor_hash, at DESC) WHERE visitor_hash IS NOT NULL;

CREATE TABLE sites_tracking (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  install_key text NOT NULL UNIQUE CHECK (install_key ~ '^trk_[A-Za-z0-9_-]{32,64}$'),
  hosts text[] NOT NULL DEFAULT '{}',
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);

CREATE TABLE sites_captured_forms (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  form_key text NOT NULL CHECK (length(form_key) BETWEEN 1 AND 200),
  page_url text NOT NULL,
  fields text[] NOT NULL DEFAULT '{}',
  mapping jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(mapping) = 'object'),
  capturable boolean NOT NULL,
  reason text,
  form_id uuid,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, id),
  UNIQUE (sub_account_id, account_id, form_key),
  FOREIGN KEY (sub_account_id, account_id, form_id) REFERENCES sites_forms (sub_account_id, account_id, id)
);

CREATE TABLE sites_analytics_settings (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  own_networks text[] NOT NULL DEFAULT '{}',
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);

CREATE TABLE sites_chat_widgets (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  channel_account_id uuid NOT NULL,
  widget_key text NOT NULL,
  state jsonb NOT NULL CHECK (jsonb_typeof(state) = 'object'),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, id),
  UNIQUE (sub_account_id, account_id, channel_account_id)
);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['sites_visitor_choices', 'sites_visits', 'sites_tracking', 'sites_captured_forms', 'sites_analytics_settings', 'sites_chat_widgets'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY migrator_all ON %I TO mados_migrator USING (true) WITH CHECK (true)', t);
    EXECUTE format(
      'CREATE POLICY app_in_scope ON %I TO mados_app
         USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
         WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))',
      t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO mados_app', t);
  END LOOP;
END
$$;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.sites_visitor_choices', 'moves', 'The consent choices made on the Sub-account''s sites go with it.'),
  ('public.sites_visits', 'moves', 'The views of the Sub-account''s sites go with it.'),
  ('public.sites_tracking', 'moves', 'The Sub-account''s tracking script goes with it.'),
  ('public.sites_captured_forms', 'moves', 'The outside forms the Sub-account captures go with it.'),
  ('public.sites_analytics_settings', 'moves', 'The Sub-account''s own networks go with it.'),
  ('public.sites_chat_widgets', 'moves', 'The Sub-account''s chat widgets go with it.');
