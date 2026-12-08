-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE consent_confirmations (
  account_id uuid NOT NULL,
  entry_id uuid NOT NULL,
  sending_business_id uuid NOT NULL,
  reply text,
  confirmed_at timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  recorded_by_kind text NOT NULL,
  recorded_by_id text NOT NULL,
  PRIMARY KEY (account_id, entry_id),
  FOREIGN KEY (account_id, entry_id) REFERENCES consent_entries (account_id, id)
);

ALTER TABLE consent_confirmations ENABLE ROW LEVEL SECURITY;
ALTER TABLE consent_confirmations FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON consent_confirmations TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_read ON consent_confirmations FOR SELECT TO mados_app
  USING (account_id = tenancy.account_id() AND (sending_business_id = ANY (tenancy.sub_account_ids())
    OR EXISTS (SELECT 1 FROM sending_business_uses u WHERE u.account_id = consent_confirmations.account_id AND u.sending_business_id = consent_confirmations.sending_business_id)));
CREATE POLICY app_append ON consent_confirmations FOR INSERT TO mados_app
  WITH CHECK (account_id = tenancy.account_id() AND (sending_business_id = ANY (tenancy.sub_account_ids())
    OR EXISTS (SELECT 1 FROM sending_business_uses u WHERE u.account_id = consent_confirmations.account_id AND u.sending_business_id = consent_confirmations.sending_business_id)));
GRANT SELECT, INSERT ON consent_confirmations TO mados_app;
