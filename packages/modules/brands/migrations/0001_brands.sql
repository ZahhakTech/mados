-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE brand_settings (
  account_id uuid NOT NULL REFERENCES accounts (id),
  brand_id uuid NOT NULL,
  logo jsonb CHECK (logo IS NULL OR jsonb_typeof(logo) = 'object'),
  favicon jsonb CHECK (favicon IS NULL OR jsonb_typeof(favicon) = 'object'),
  colours jsonb NOT NULL DEFAULT '{"primary":"#1f6feb"}' CHECK (jsonb_typeof(colours) = 'object'),
  default_locale text NOT NULL DEFAULT 'en',
  help_url text,
  neutral_host text NOT NULL CHECK (neutral_host = lower(neutral_host)),
  link_host text,
  email_domain text,
  email_from_name text,
  layout jsonb NOT NULL DEFAULT '{"kind":"side","collapsed":false}' CHECK (jsonb_typeof(layout) = 'object'),
  payment_account_id uuid,
  css text NOT NULL DEFAULT '' CHECK (char_length(css) <= 100000),
  words jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(words) = 'object'),
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (account_id, brand_id)
);
CREATE UNIQUE INDEX brand_settings_one_neutral_host ON brand_settings (neutral_host);

CREATE TABLE brand_domains (
  account_id uuid NOT NULL REFERENCES accounts (id),
  id uuid NOT NULL,
  brand_id uuid NOT NULL,
  host text NOT NULL CHECK (host = lower(host) AND host ~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$'),
  purpose text NOT NULL CHECK (purpose IN ('app', 'portal', 'help', 'mcp', 'links', 'email')),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'verified', 'failing')),
  token text NOT NULL,
  certificate text NOT NULL DEFAULT 'none' CHECK (certificate IN ('none', 'issuing', 'issued')),
  removed_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, id)
);
CREATE UNIQUE INDEX brand_domains_one_live_host ON brand_domains (host) WHERE removed_at IS NULL;
CREATE INDEX brand_domains_by_brand ON brand_domains (account_id, brand_id);

CREATE TABLE brand_menus (
  account_id uuid NOT NULL REFERENCES accounts (id),
  id uuid NOT NULL,
  brand_id uuid NOT NULL,
  client_plan_id uuid,
  items jsonb NOT NULL CHECK (jsonb_typeof(items) = 'array'),
  allow_ids boolean NOT NULL DEFAULT false,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (account_id, id),
  UNIQUE NULLS NOT DISTINCT (account_id, brand_id, client_plan_id)
);

CREATE TABLE brand_hosts (
  account_id uuid NOT NULL REFERENCES accounts (id),
  host text NOT NULL,
  brand_id uuid NOT NULL,
  provisioned_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, host)
);
ALTER TABLE brand_hosts ENABLE ROW LEVEL SECURITY;
ALTER TABLE brand_hosts FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON brand_hosts TO mados_migrator USING (true) WITH CHECK (true);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['brand_settings', 'brand_domains', 'brand_menus'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY migrator_all ON %I TO mados_migrator USING (true) WITH CHECK (true)', t);
    EXECUTE format(
      'CREATE POLICY app_own_account ON %I TO mados_app
         USING (account_id = tenancy.account_id()) WITH CHECK (account_id = tenancy.account_id())',
      t);
  END LOOP;
END
$$;

GRANT SELECT, INSERT, UPDATE ON brand_settings, brand_domains, brand_menus TO mados_app;
