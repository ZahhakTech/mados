-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE social_competitors (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  network text NOT NULL CHECK (network ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  handle text NOT NULL CHECK (handle ~ '^[A-Za-z0-9._-]{1,100}$'),
  name text NOT NULL DEFAULT '',
  added_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);
CREATE UNIQUE INDEX social_competitors_handle ON social_competitors (sub_account_id, account_id, network, lower(handle)) WHERE deleted_at IS NULL;

ALTER TABLE social_competitors ENABLE ROW LEVEL SECURITY;
ALTER TABLE social_competitors FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON social_competitors TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON social_competitors TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));

GRANT SELECT, INSERT, UPDATE ON social_competitors TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.social_competitors', 'moves', 'The Sub-account''s compared accounts go with it.');
