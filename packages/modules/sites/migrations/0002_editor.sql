-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE sites_editor_sessions (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  project_id uuid NOT NULL,
  page_id uuid NOT NULL,
  token_hash text NOT NULL UNIQUE,
  principal_kind text NOT NULL,
  principal_id text NOT NULL,
  on_behalf_of text,
  name text NOT NULL,
  mode text NOT NULL CHECK (mode IN ('edit', 'read-only')),
  expires_at timestamptz NOT NULL,
  closed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, project_id) REFERENCES sites_projects (sub_account_id, account_id, id)
);
CREATE INDEX sites_editor_sessions_by_page ON sites_editor_sessions (sub_account_id, project_id, page_id, expires_at DESC) WHERE closed_at IS NULL;

ALTER TABLE sites_editor_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE sites_editor_sessions FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON sites_editor_sessions TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON sites_editor_sessions TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT, UPDATE ON sites_editor_sessions TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.sites_editor_sessions', 'dropped', 'Editor sessions live for an hour at most; the editor is opened again after the move.');

INSERT INTO secrets.plain_columns (relation, column_name, why) VALUES
  ('public.sites_editor_sessions', 'token_hash', 'The SHA-256 hash of an editor token, compared with the hash of the token a request brings; the token itself is never stored.');
