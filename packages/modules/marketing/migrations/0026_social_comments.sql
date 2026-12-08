-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE social_comments (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  network text NOT NULL CHECK (network ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  account_ref text NOT NULL CHECK (btrim(account_ref) <> ''),
  post_id text NOT NULL CHECK (btrim(post_id) <> ''),
  body text NOT NULL CHECK (btrim(body) <> ''),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'posted', 'failed')),
  tries integer NOT NULL DEFAULT 0 CHECK (tries >= 0),
  comment_id text,
  reason text,
  trying_until timestamptz,
  reported_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);
CREATE UNIQUE INDEX social_comments_id ON social_comments (id);
CREATE INDEX social_comments_open ON social_comments (sub_account_id, account_id, network, account_ref) WHERE status <> 'posted';

ALTER TABLE social_comments ENABLE ROW LEVEL SECURITY;
ALTER TABLE social_comments FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON social_comments TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON social_comments TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));

GRANT SELECT, INSERT, UPDATE ON social_comments TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.social_comments', 'moves', 'First comments of the Sub-account''s posts, which go with their accounts.');
