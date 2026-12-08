-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE sites_projects (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  name text NOT NULL CHECK (btrim(name) <> '' AND char_length(name) <= 255),
  type text NOT NULL CHECK (type IN ('website', 'funnel', 'store', 'webinar', 'blog', 'form', 'survey', 'quiz')),
  draft_version integer NOT NULL CHECK (draft_version > 0),
  last_version integer NOT NULL CHECK (last_version >= draft_version),
  live jsonb CHECK (live IS NULL OR jsonb_typeof(live) = 'object'),
  site_key text NOT NULL UNIQUE CHECK (site_key ~ '^[a-z0-9]{8,40}$'),
  origin jsonb NOT NULL DEFAULT '{"kind": "blank"}' CHECK (jsonb_typeof(origin) = 'object'),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  purge_at timestamptz,
  purged_at timestamptz,
  CHECK ((deleted_at IS NULL) = (purge_at IS NULL)),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);
CREATE INDEX sites_projects_by_change ON sites_projects (sub_account_id, updated_at DESC, id DESC) WHERE deleted_at IS NULL;
CREATE INDEX sites_projects_in_trash ON sites_projects (sub_account_id, deleted_at DESC) WHERE deleted_at IS NOT NULL AND purged_at IS NULL;

CREATE TABLE sites_versions (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  project_id uuid NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  name text NOT NULL,
  files jsonb NOT NULL CHECK (jsonb_typeof(files) = 'object'),
  note text NOT NULL DEFAULT 'save',
  changed text[] NOT NULL DEFAULT '{}',
  restored_from integer,
  saved_by_kind text NOT NULL,
  saved_by_id text NOT NULL,
  on_behalf_of text,
  saved_at timestamptz NOT NULL,
  deleted_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, project_id, version),
  FOREIGN KEY (sub_account_id, account_id, project_id) REFERENCES sites_projects (sub_account_id, account_id, id)
);

CREATE TABLE sites_builds (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  project_id uuid NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  status text NOT NULL CHECK (status IN ('succeeded', 'failed', 'refused')),
  files jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(files) = 'object'),
  error text,
  log text[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, project_id) REFERENCES sites_projects (sub_account_id, account_id, id)
);
CREATE INDEX sites_builds_by_project ON sites_builds (sub_account_id, project_id, created_at DESC);

CREATE TABLE sites_previews (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  token_hash text NOT NULL UNIQUE,
  project_id uuid NOT NULL,
  version integer NOT NULL,
  principal text NOT NULL,
  files jsonb NOT NULL CHECK (jsonb_typeof(files) = 'object'),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, project_id) REFERENCES sites_projects (sub_account_id, account_id, id)
);
CREATE INDEX sites_previews_by_version ON sites_previews (sub_account_id, project_id, version, principal, expires_at DESC);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['sites_projects', 'sites_versions', 'sites_builds', 'sites_previews'] LOOP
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
  ('public.sites_projects', 'moves', 'The Sub-account''s own sites, funnels and forms go with it.'),
  ('public.sites_versions', 'moves', 'The versions of the projects that move.'),
  ('public.sites_builds', 'moves', 'What the projects that move published.'),
  ('public.sites_previews', 'dropped', 'Preview links live for minutes; a new one is made after the move.');

INSERT INTO secrets.plain_columns (relation, column_name, why) VALUES
  ('public.sites_previews', 'token_hash', 'The SHA-256 hash of a preview link''s token, compared with the hash of the token a request brings; the token itself is never stored.');
