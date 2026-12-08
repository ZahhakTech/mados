-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE sites_posts (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  project_id uuid NOT NULL,
  title text NOT NULL CHECK (btrim(title) <> '' AND char_length(title) <= 300),
  slug text NOT NULL CHECK (slug ~ '^[a-z0-9][a-z0-9-]{0,119}$'),
  status text NOT NULL CHECK (status IN ('draft', 'scheduled', 'published')),
  draft jsonb NOT NULL CHECK (jsonb_typeof(draft) = 'object'),
  live jsonb CHECK (live IS NULL OR jsonb_typeof(live) = 'object'),
  scheduled_for timestamptz,
  published_at timestamptz,
  old_slugs text[] NOT NULL DEFAULT '{}',
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, project_id) REFERENCES sites_projects (sub_account_id, account_id, id)
);
CREATE INDEX sites_posts_by_project ON sites_posts (sub_account_id, project_id, published_at DESC) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX sites_posts_slug ON sites_posts (sub_account_id, project_id, slug) WHERE deleted_at IS NULL;

ALTER TABLE sites_projects ADD COLUMN settings jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(settings) = 'object');

ALTER TABLE sites_posts ENABLE ROW LEVEL SECURITY;
ALTER TABLE sites_posts FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON sites_posts TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON sites_posts TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT, UPDATE ON sites_posts TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.sites_posts', 'moves', 'The posts of the blogs that move go with them.');
