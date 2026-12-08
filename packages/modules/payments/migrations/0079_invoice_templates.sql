-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE payments.invoice_templates (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('invoice', 'estimate')),
  name text NOT NULL CHECK (btrim(name) <> '' AND length(name) <= 200),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  definition jsonb NOT NULL CHECK (jsonb_typeof(definition) = 'object' AND jsonb_typeof(definition -> 'lines') = 'array'),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);
CREATE INDEX invoice_templates_by_name ON payments.invoice_templates (sub_account_id, account_id, lower(name), id) WHERE deleted_at IS NULL;

ALTER TABLE payments.invoice_templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE payments.invoice_templates FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON payments.invoice_templates TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON payments.invoice_templates TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT, UPDATE ON payments.invoice_templates TO mados_app;
