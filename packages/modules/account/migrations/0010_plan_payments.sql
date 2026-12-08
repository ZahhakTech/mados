-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE plan_payments (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL REFERENCES accounts (id),
  id uuid NOT NULL,
  subscription_id uuid NOT NULL,
  provider text NOT NULL CHECK (btrim(provider) <> ''),
  event_id text NOT NULL CHECK (btrim(event_id) <> ''),
  kind text NOT NULL CHECK (kind IN ('paid', 'failed', 'refunded')),
  provider_payment_id text,
  amount_micros bigint NOT NULL CHECK (amount_micros >= 0),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, id),
  UNIQUE (account_id, provider, event_id)
);
CREATE INDEX plan_payments_by_month ON plan_payments (account_id, at);
CREATE INDEX plan_payments_by_payment ON plan_payments (account_id, provider_payment_id) WHERE provider_payment_id IS NOT NULL;

ALTER TABLE plan_payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE plan_payments FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON plan_payments TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON plan_payments TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT ON plan_payments TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.plan_payments', 'stays', 'What was paid for the old Account''s Client plan is that Account''s ledger and stays in its books.');
INSERT INTO tenancy.purge_keeps (relation, rows, why) VALUES
  ('public.plan_payments', NULL, 'Payments, failures and refunds of Client plans, which the law requires to be kept.');
