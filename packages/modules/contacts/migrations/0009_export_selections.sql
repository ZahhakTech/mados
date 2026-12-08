-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE contact_export_selections (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  principal_kind text NOT NULL,
  principal_id text NOT NULL,
  ask_hash text NOT NULL,
  contact_ids uuid[] NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  used_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);
CREATE UNIQUE INDEX contact_export_selections_asked ON contact_export_selections (sub_account_id, account_id, principal_kind, principal_id, ask_hash) WHERE used_at IS NULL;

ALTER TABLE contact_export_selections ENABLE ROW LEVEL SECURITY;
ALTER TABLE contact_export_selections FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON contact_export_selections TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON contact_export_selections TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT, UPDATE ON contact_export_selections TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.contact_export_selections', 'dropped', 'An agent''s export waiting for approval names Contacts of the Sub-account; the approval does not move with it.')
ON CONFLICT (relation) DO UPDATE SET rule = EXCLUDED.rule, why = EXCLUDED.why;
