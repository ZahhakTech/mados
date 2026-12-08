-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE payments.payouts (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  payment_account_id uuid NOT NULL,
  recipient_name text NOT NULL,
  recipient_email text NOT NULL,
  amount_micros bigint NOT NULL CHECK (amount_micros > 0),
  currency text NOT NULL,
  description text NOT NULL,
  reference_module text NOT NULL,
  reference_id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('unknown', 'pending', 'paid', 'failed')),
  reason text,
  provider_payout_id text,
  created_at timestamptz NOT NULL,
  settled_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  UNIQUE (sub_account_id, account_id, reference_module, reference_id)
);
CREATE UNIQUE INDEX payouts_by_provider ON payments.payouts (account_id, payment_account_id, provider_payout_id) WHERE provider_payout_id IS NOT NULL;

ALTER TABLE payments.payouts ENABLE ROW LEVEL SECURITY;
ALTER TABLE payments.payouts FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON payments.payouts TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON payments.payouts TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT, UPDATE ON payments.payouts TO mados_app;
