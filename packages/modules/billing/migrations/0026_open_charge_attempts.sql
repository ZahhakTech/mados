-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE billing.open_charge_attempts (
  account_id uuid NOT NULL REFERENCES public.accounts (id),
  invoice_id uuid NOT NULL,
  invoice jsonb NOT NULL,
  provider text NOT NULL,
  charge_key text NOT NULL,
  card_ref text NOT NULL,
  card jsonb,
  asked_at timestamptz NOT NULL,
  PRIMARY KEY (account_id, invoice_id)
);
CREATE UNIQUE INDEX open_charge_attempts_key ON billing.open_charge_attempts (account_id, charge_key);
ALTER TABLE billing.open_charge_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing.open_charge_attempts FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON billing.open_charge_attempts TO mados_migrator USING (true) WITH CHECK (true);

INSERT INTO secrets.plain_columns (relation, column_name, why) VALUES
  ('billing.open_charge_attempts', 'card_ref', 'The saved card reference an open invoice''s unanswered charge was asked with, chargeable only with our payment provider key.');
INSERT INTO tenancy.purge_keeps (relation, rows, why) VALUES
  ('billing.open_charge_attempts', NULL, 'An unresolved payment of an open invoice, kept until the provider''s answer settles it.');
