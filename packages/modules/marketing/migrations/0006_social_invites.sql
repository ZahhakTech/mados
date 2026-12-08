-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE social_account_invites (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  email text NOT NULL CHECK (email ~ '^[^@[:space:]]+@[^@[:space:]]+$'),
  link_sha256 text NOT NULL CHECK (link_sha256 ~ '^[0-9a-f]{64}$'),
  link_secret_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  expires_at timestamptz NOT NULL,
  requested_by text NOT NULL,
  requested_by_user uuid,
  requester_name text NOT NULL DEFAULT '',
  email_status text,
  email_detail text,
  created_at timestamptz NOT NULL DEFAULT now(),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  UNIQUE (link_sha256),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id),
  FOREIGN KEY (sub_account_id, account_id, link_secret_id) REFERENCES secrets.secrets (sub_account_id, account_id, id)
);
CREATE INDEX social_account_invites_by_email ON social_account_invites (sub_account_id, lower(email));

ALTER TABLE social_account_invites ENABLE ROW LEVEL SECURITY;
ALTER TABLE social_account_invites FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON social_account_invites TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON social_account_invites TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));

GRANT SELECT, INSERT, UPDATE ON social_account_invites TO mados_app;

UPDATE engine.due_tools SET planned_by = planned_by || '{social-accounts.invites.connect}', planned_by_kinds = '{visitor}' WHERE tool = 'social-accounts.sync';

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.social_account_invites', 'moves', 'The Sub-account''s invites to connect social accounts go with it.');
