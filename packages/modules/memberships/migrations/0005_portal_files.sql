-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE membership_file_shares (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  batch_id uuid NOT NULL,
  contact_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('file', 'folder')),
  target_id uuid NOT NULL,
  name text NOT NULL,
  files jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(files) = 'array'),
  shared_by jsonb,
  created_at timestamptz NOT NULL,
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, contact_id) REFERENCES records (sub_account_id, account_id, id)
);
CREATE UNIQUE INDEX membership_file_shares_once ON membership_file_shares (sub_account_id, account_id, contact_id, kind, target_id) WHERE deleted_at IS NULL;
CREATE INDEX membership_file_shares_batch ON membership_file_shares (sub_account_id, batch_id);

ALTER TABLE membership_file_shares ENABLE ROW LEVEL SECURITY;
ALTER TABLE membership_file_shares FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON membership_file_shares TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON membership_file_shares TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT, UPDATE ON membership_file_shares TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.membership_file_shares', 'moves', 'Files shared with its Members'' portals go with the Sub-account.');
