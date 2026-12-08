-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE contact_exports ADD COLUMN contact_ids uuid[] NOT NULL DEFAULT '{}';
CREATE INDEX contact_exports_by_contact ON contact_exports USING gin (contact_ids);

CREATE TABLE contact_data_exports (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  contact_id uuid NOT NULL,
  file_id uuid NOT NULL,
  created_by_kind text NOT NULL,
  created_by_id text NOT NULL,
  created_for uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, contact_id) REFERENCES contacts (sub_account_id, account_id, id)
);
CREATE INDEX contact_data_exports_by_contact ON contact_data_exports (sub_account_id, contact_id);

ALTER TABLE contact_data_exports ENABLE ROW LEVEL SECURITY;
ALTER TABLE contact_data_exports FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON contact_data_exports TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON contact_data_exports TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT ON contact_data_exports TO mados_app;
