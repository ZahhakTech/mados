-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE builder_projects (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  name text NOT NULL CHECK (btrim(name) <> '' AND char_length(name) <= 255),
  kind text NOT NULL CHECK (kind IN ('web', 'email', 'print')),
  styles jsonb NOT NULL DEFAULT '{"tokens": {}}' CHECK (jsonb_typeof(styles) = 'object'),
  pages jsonb NOT NULL CHECK (jsonb_typeof(pages) = 'array'),
  draft_version integer NOT NULL CHECK (draft_version > 0),
  starter text,
  live jsonb CHECK (live IS NULL OR jsonb_typeof(live) = 'object'),
  site_key text NOT NULL UNIQUE CHECK (site_key ~ '^[a-z0-9]{8,40}$'),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);
CREATE INDEX builder_projects_by_change ON builder_projects (sub_account_id, updated_at DESC, id DESC) WHERE deleted_at IS NULL;

CREATE TABLE builder_versions (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  project_id uuid NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  name text NOT NULL,
  styles jsonb NOT NULL,
  pages jsonb NOT NULL,
  saved_by_kind text NOT NULL,
  saved_by_id text NOT NULL,
  on_behalf_of text,
  saved_at timestamptz NOT NULL,
  PRIMARY KEY (sub_account_id, account_id, project_id, version),
  FOREIGN KEY (sub_account_id, account_id, project_id) REFERENCES builder_projects (sub_account_id, account_id, id)
);

CREATE TABLE builder_builds (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  project_id uuid NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  files jsonb NOT NULL CHECK (jsonb_typeof(files) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, project_id) REFERENCES builder_projects (sub_account_id, account_id, id)
);

CREATE TABLE builder_previews (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  token_hash text NOT NULL UNIQUE,
  project_id uuid NOT NULL,
  principal text NOT NULL,
  body_hash text NOT NULL,
  content_type text NOT NULL,
  body bytea NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, project_id) REFERENCES builder_projects (sub_account_id, account_id, id)
);
CREATE INDEX builder_previews_by_page ON builder_previews (sub_account_id, project_id, body_hash, expires_at DESC);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['builder_projects', 'builder_versions', 'builder_builds', 'builder_previews'] LOOP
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
  ('public.builder_projects', 'moves', 'The Sub-account''s own pages, emails and documents go with it.'),
  ('public.builder_versions', 'moves', 'The versions of the projects that move.'),
  ('public.builder_builds', 'moves', 'What the projects that move published.'),
  ('public.builder_previews', 'dropped', 'Preview links live for minutes; a new one is made after the move.');
