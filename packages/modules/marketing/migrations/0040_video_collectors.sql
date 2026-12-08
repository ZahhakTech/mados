-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE video_collectors (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  slug text NOT NULL,
  status text NOT NULL DEFAULT 'published' CHECK (status IN ('draft', 'published')),
  config jsonb NOT NULL CHECK (jsonb_typeof(config) = 'object'),
  business_name text NOT NULL DEFAULT '',
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);
CREATE UNIQUE INDEX video_collectors_slug ON video_collectors (sub_account_id, account_id, slug);
CREATE INDEX video_collectors_live ON video_collectors (sub_account_id, account_id, created_at DESC) WHERE deleted_at IS NULL;

ALTER TABLE video_collectors ENABLE ROW LEVEL SECURITY;
ALTER TABLE video_collectors FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON video_collectors TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON video_collectors TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));

GRANT SELECT, INSERT, UPDATE ON video_collectors TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.video_collectors', 'moves', 'The Sub-account''s Video collectors go with it.');

ALTER TABLE video_testimonials
  ADD COLUMN collector_id uuid,
  ADD COLUMN marketing_consent boolean NOT NULL DEFAULT false;
ALTER TABLE video_testimonials ALTER COLUMN channel DROP NOT NULL;
ALTER TABLE video_testimonials ALTER COLUMN send_status DROP NOT NULL;
ALTER TABLE video_testimonials ALTER COLUMN link_secret_id DROP NOT NULL;
CREATE INDEX video_testimonials_by_collector ON video_testimonials (sub_account_id, account_id, collector_id, received_at DESC) WHERE collector_id IS NOT NULL;
