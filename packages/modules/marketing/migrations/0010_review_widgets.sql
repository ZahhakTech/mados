-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE review_widgets (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  name text NOT NULL CHECK (btrim(name) <> ''),
  source_ids uuid[] NOT NULL DEFAULT '{}',
  min_rating smallint NOT NULL DEFAULT 1 CHECK (min_rating BETWEEN 1 AND 5),
  max_reviews smallint NOT NULL DEFAULT 10 CHECK (max_reviews BETWEEN 1 AND 100),
  layout text NOT NULL DEFAULT 'list' CHECK (layout IN ('list', 'grid', 'carousel', 'badge')),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published')),
  slug text NOT NULL CHECK (slug ~ '^[A-Za-z0-9_-]{22,128}$'),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  UNIQUE (slug),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);

ALTER TABLE review_widgets ENABLE ROW LEVEL SECURITY;
ALTER TABLE review_widgets FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON review_widgets TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON review_widgets TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));

GRANT SELECT, INSERT, UPDATE ON review_widgets TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.review_widgets', 'moves', 'The Sub-account''s review widgets go with it.');
