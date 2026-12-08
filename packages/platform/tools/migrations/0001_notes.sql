-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE notes (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  body text NOT NULL CHECK (btrim(body) <> '' AND char_length(body) <= 5000),
  tags text[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL,
  removed_at timestamptz,
  created_by_kind text NOT NULL CHECK (created_by_kind <> ''),
  created_by_id text NOT NULL CHECK (created_by_id <> ''),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);

ALTER TABLE notes ENABLE ROW LEVEL SECURITY;
ALTER TABLE notes FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON notes TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON notes TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT, UPDATE ON notes TO mados_app;
