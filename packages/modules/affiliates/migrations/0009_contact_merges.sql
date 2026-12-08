-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE affiliate_contact_merges (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  merged_id uuid NOT NULL,
  kept_id uuid NOT NULL,
  email_hash text CHECK (email_hash IS NULL OR email_hash ~ '^[0-9a-f]{64}$'),
  merged_made_at timestamptz NOT NULL,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, merged_id),
  UNIQUE (sub_account_id, account_id, id)
);
CREATE INDEX affiliate_contact_merges_email ON affiliate_contact_merges (sub_account_id, email_hash, merged_made_at DESC) WHERE email_hash IS NOT NULL;

ALTER TABLE affiliate_contact_merges ENABLE ROW LEVEL SECURITY;
ALTER TABLE affiliate_contact_merges FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON affiliate_contact_merges TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON affiliate_contact_merges TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT, UPDATE, DELETE ON affiliate_contact_merges TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.affiliate_contact_merges', 'moves', 'Which of the Sub-account''s Contacts went into which, for referrals by email.');
