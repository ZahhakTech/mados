-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE email_campaign_folders (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);
CREATE UNIQUE INDEX email_campaign_folders_name ON email_campaign_folders (sub_account_id, account_id, lower(name)) WHERE deleted_at IS NULL;

ALTER TABLE email_campaign_folders ENABLE ROW LEVEL SECURITY;
ALTER TABLE email_campaign_folders FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON email_campaign_folders TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON email_campaign_folders TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));

GRANT SELECT, INSERT, UPDATE ON email_campaign_folders TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.email_campaign_folders', 'moves', 'The Sub-account''s email Campaign folders go with it.');

ALTER TABLE campaigns ADD COLUMN folder_id uuid;
CREATE INDEX campaigns_email_list ON campaigns (sub_account_id, account_id, updated_at DESC, id DESC) WHERE type = 'email' AND deleted_at IS NULL;
