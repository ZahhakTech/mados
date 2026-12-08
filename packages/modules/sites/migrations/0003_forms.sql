-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE sites_forms (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  project_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('form', 'survey', 'quiz')),
  name text NOT NULL CHECK (btrim(name) <> '' AND char_length(name) <= 255),
  draft jsonb NOT NULL CHECK (jsonb_typeof(draft) = 'object'),
  live jsonb CHECK (live IS NULL OR jsonb_typeof(live) = 'object'),
  open boolean NOT NULL DEFAULT true,
  draft_version integer NOT NULL DEFAULT 1 CHECK (draft_version > 0),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, project_id) REFERENCES sites_projects (sub_account_id, account_id, id)
);
CREATE UNIQUE INDEX sites_forms_one_per_project ON sites_forms (sub_account_id, project_id);

CREATE TABLE sites_form_themes (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  name text NOT NULL CHECK (btrim(name) <> '' AND char_length(name) <= 120),
  tokens jsonb NOT NULL CHECK (jsonb_typeof(tokens) = 'object'),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);

CREATE TABLE sites_submissions (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  form_id uuid NOT NULL,
  contact_id uuid,
  answers jsonb NOT NULL CHECK (jsonb_typeof(answers) = 'object'),
  page_url text,
  source jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(source) = 'object'),
  status text NOT NULL CHECK (status IN ('finished', 'partial', 'spam')),
  order_id uuid,
  slide integer NOT NULL DEFAULT 0,
  result jsonb,
  idempotency_key text,
  device_hash text,
  client_hash text,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, form_id) REFERENCES sites_forms (sub_account_id, account_id, id)
);
CREATE INDEX sites_submissions_by_form ON sites_submissions (sub_account_id, form_id, created_at DESC);
CREATE UNIQUE INDEX sites_submissions_once ON sites_submissions (sub_account_id, form_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX sites_submissions_by_device ON sites_submissions (sub_account_id, form_id, device_hash, created_at DESC) WHERE device_hash IS NOT NULL;
CREATE INDEX sites_submissions_by_client ON sites_submissions (sub_account_id, form_id, client_hash, created_at DESC) WHERE client_hash IS NOT NULL;

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['sites_forms', 'sites_form_themes', 'sites_submissions'] LOOP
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
  ('public.sites_forms', 'moves', 'The Sub-account''s own forms, surveys and quizzes go with it.'),
  ('public.sites_form_themes', 'moves', 'The Sub-account''s saved form themes go with it.'),
  ('public.sites_submissions', 'moves', 'The answers its forms took go with it.');

INSERT INTO secrets.plain_columns (relation, column_name, why) VALUES
  ('public.sites_submissions', 'idempotency_key', 'The key a visitor''s page sends so a double press is saved once; it opens nothing.'),
  ('public.sites_form_themes', 'tokens', 'A form theme''s design tokens: colours, fonts and sizes, nothing secret.');
