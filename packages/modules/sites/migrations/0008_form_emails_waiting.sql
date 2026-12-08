-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE sites_form_emails (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  approval_id uuid NOT NULL,
  submission_id uuid NOT NULL,
  address text NOT NULL,
  grant_id uuid NOT NULL,
  email jsonb NOT NULL CHECK (jsonb_typeof(email) = 'object'),
  status text NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'sent', 'closed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, approval_id),
  FOREIGN KEY (sub_account_id, account_id, submission_id) REFERENCES sites_submissions (sub_account_id, account_id, id) ON DELETE CASCADE
);
CREATE INDEX sites_form_emails_waiting ON sites_form_emails (sub_account_id, created_at) WHERE status = 'waiting';
CREATE INDEX sites_form_emails_by_submission ON sites_form_emails (sub_account_id, submission_id);

ALTER TABLE sites_form_emails ENABLE ROW LEVEL SECURITY;
ALTER TABLE sites_form_emails FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON sites_form_emails TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON sites_form_emails TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT, UPDATE ON sites_form_emails TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.sites_form_emails', 'moves', 'The form emails its submissions wait to send go with them.');
