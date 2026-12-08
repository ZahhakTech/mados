-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE records DROP CONSTRAINT records_kind_check;
ALTER TABLE records ADD CONSTRAINT records_kind_check CHECK (
  kind ~ '^(contact|company|opportunity|task|project|ticket|booking|product|prospect|custom:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$'
);

ALTER TABLE custom_fields DROP CONSTRAINT custom_fields_kind_check;
ALTER TABLE custom_fields ADD CONSTRAINT custom_fields_kind_check CHECK (
  kind ~ '^(contact|company|opportunity|task|project|ticket|product|prospect|custom:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$'
);

CREATE TABLE prospects (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 300),
  category text CHECK (category IS NULL OR char_length(category) <= 200),
  address text CHECK (address IS NULL OR char_length(address) <= 500),
  city text CHECK (city IS NULL OR char_length(city) <= 200),
  phone text CHECK (phone IS NULL OR char_length(phone) <= 40),
  email text CHECK (email IS NULL OR char_length(email) <= 320),
  website text CHECK (website IS NULL OR char_length(website) <= 2048),
  rating numeric(3, 2) CHECK (rating IS NULL OR rating BETWEEN 0 AND 5),
  review_count integer CHECK (review_count IS NULL OR review_count >= 0),
  source_kind text NOT NULL CHECK (source_kind IN ('manual', 'provider')),
  source_provider text CHECK (source_provider IS NULL OR char_length(source_provider) <= 100),
  source_ref text CHECK (source_ref IS NULL OR char_length(source_ref) <= 300),
  name_folded text COLLATE "C" GENERATED ALWAYS AS (lower(name)) STORED,
  city_folded text COLLATE "C" GENERATED ALWAYS AS (lower(city)) STORED,
  category_folded text COLLATE "C" GENERATED ALWAYS AS (lower(category)) STORED,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, id),
  CHECK ((source_kind = 'manual') = (source_ref IS NULL)),
  FOREIGN KEY (sub_account_id, account_id, id) REFERENCES records (sub_account_id, account_id, id)
);
CREATE INDEX prospects_source ON prospects (sub_account_id, source_provider, source_ref) WHERE source_ref IS NOT NULL;
CREATE INDEX prospects_name_folded ON prospects (sub_account_id, account_id, name_folded, id);
CREATE INDEX prospects_city_folded ON prospects (sub_account_id, account_id, city_folded, id);
CREATE INDEX prospects_category_folded ON prospects (sub_account_id, account_id, category_folded, id);

CREATE TABLE prospect_search_results (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  provider text NOT NULL,
  ref text NOT NULL CHECK (char_length(ref) BETWEEN 1 AND 300),
  details jsonb NOT NULL CHECK (jsonb_typeof(details) = 'object'),
  found_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (sub_account_id, account_id, provider, ref)
);
CREATE INDEX prospect_search_results_expiry ON prospect_search_results (expires_at);

CREATE TABLE prospect_drafts (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  prospect_id uuid NOT NULL,
  channel text NOT NULL CHECK (channel IN ('email', 'sms')),
  subject text CHECK (subject IS NULL OR char_length(subject) <= 300),
  body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 20000),
  created_by_kind text NOT NULL,
  created_by_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, prospect_id) REFERENCES prospects (sub_account_id, account_id, id)
);
CREATE INDEX prospect_drafts_prospect ON prospect_drafts (sub_account_id, prospect_id, created_at DESC);

CREATE TABLE prospect_audits (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  prospect_id uuid NOT NULL,
  business_name text NOT NULL,
  website text,
  score integer NOT NULL CHECK (score BETWEEN 0 AND 100),
  sections jsonb NOT NULL CHECK (jsonb_typeof(sections) = 'array'),
  provider text NOT NULL,
  share_token text UNIQUE CHECK (share_token IS NULL OR share_token ~ '^[A-Za-z0-9_-]{22,64}$'),
  share_host text,
  shared_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, prospect_id) REFERENCES prospects (sub_account_id, account_id, id)
);
CREATE INDEX prospect_audits_prospect ON prospect_audits (sub_account_id, prospect_id, created_at DESC);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['prospects', 'prospect_search_results', 'prospect_drafts', 'prospect_audits'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY migrator_all ON %I TO mados_migrator USING (true) WITH CHECK (true)', t);
    EXECUTE format('CREATE POLICY app_in_scope ON %I TO mados_app USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids())) WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO mados_app', t);
  END LOOP;
END $$;
GRANT DELETE ON prospect_search_results TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.prospects', 'moves', 'The prospects of the Sub-accounts that move, with their Records.'),
  ('public.prospect_search_results', 'moves', 'What the moving Sub-accounts searched for in the last day.'),
  ('public.prospect_drafts', 'moves', 'The outreach drafted for the prospects that move.'),
  ('public.prospect_audits', 'moves', 'The audits of the prospects that move; a shared link keeps working.');

INSERT INTO secrets.plain_columns (relation, column_name, why) VALUES
  ('public.prospect_audits', 'share_token', 'A public link token: a shared audit''s address carries it, and the Sub-account hands that address to the business; it shows that one report and nothing else, and revoking the link ends it.');
