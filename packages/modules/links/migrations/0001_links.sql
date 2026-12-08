-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE links (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  code text NOT NULL UNIQUE CHECK (code ~ '^[A-Za-z0-9]{6,16}$'),
  host text NOT NULL CHECK (host ~ '^[a-z0-9][a-z0-9.:-]{0,252}$'),
  kind text NOT NULL CHECK (kind IN ('short', 'qr', 'trigger', 'card')),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
  destination jsonb NOT NULL CHECK (jsonb_typeof(destination) = 'object'),
  target text NOT NULL CHECK (char_length(target) BETWEEN 1 AND 4096),
  style jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(style) = 'object'),
  expires_at timestamptz,
  fallback_url text CHECK (fallback_url IS NULL OR char_length(fallback_url) BETWEEN 1 AND 4096),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, id)
);
CREATE INDEX links_list ON links (sub_account_id, created_at DESC, id DESC) WHERE deleted_at IS NULL;

CREATE TABLE link_hits (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  link_id uuid NOT NULL,
  at timestamptz NOT NULL,
  via text NOT NULL CHECK (via IN ('click', 'scan')),
  scanner boolean NOT NULL DEFAULT false,
  device text NOT NULL CHECK (device IN ('mobile', 'tablet', 'desktop', 'other')),
  country text CHECK (country IS NULL OR char_length(country) BETWEEN 1 AND 8),
  region text CHECK (region IS NULL OR char_length(region) BETWEEN 1 AND 200),
  city text CHECK (city IS NULL OR char_length(city) BETWEEN 1 AND 200),
  contact_id uuid,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, link_id) REFERENCES links (sub_account_id, account_id, id)
);
CREATE INDEX link_hits_link ON link_hits (sub_account_id, link_id, at);
CREATE INDEX link_hits_contact ON link_hits (sub_account_id, contact_id, at DESC) WHERE contact_id IS NOT NULL;

ALTER TABLE links ENABLE ROW LEVEL SECURITY;
ALTER TABLE links FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON links TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON links TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT, UPDATE ON links TO mados_app;

ALTER TABLE link_hits ENABLE ROW LEVEL SECURITY;
ALTER TABLE link_hits FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON link_hits TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON link_hits TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT ON link_hits TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.links', 'moves', 'The links of the Sub-accounts that move, with their codes.'),
  ('public.link_hits', 'moves', 'The scans and clicks of the links that move.');
