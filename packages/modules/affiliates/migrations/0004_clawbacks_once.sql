-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE affiliate_commissions ADD COLUMN deducted_micros bigint NOT NULL DEFAULT 0 CHECK (deducted_micros >= 0 AND deducted_micros <= reversed_micros);

CREATE TABLE affiliate_clawbacks (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  payout_id uuid NOT NULL,
  commission_id uuid NOT NULL,
  amount_micros bigint NOT NULL CHECK (amount_micros > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, payout_id, commission_id),
  FOREIGN KEY (sub_account_id, account_id, payout_id) REFERENCES affiliate_payouts (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, commission_id) REFERENCES affiliate_commissions (sub_account_id, account_id, id)
);
CREATE INDEX affiliate_clawbacks_commission ON affiliate_clawbacks (sub_account_id, account_id, commission_id);

ALTER TABLE affiliate_clawbacks ENABLE ROW LEVEL SECURITY;
ALTER TABLE affiliate_clawbacks FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON affiliate_clawbacks TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON affiliate_clawbacks TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT ON affiliate_clawbacks TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.affiliate_clawbacks', 'moves', 'What the payouts of the affiliates that move took back of their commissions.');

INSERT INTO affiliate_clawbacks (sub_account_id, account_id, payout_id, commission_id, amount_micros)
SELECT sub_account_id, account_id, clawback_payout_id, id, reversed_micros FROM affiliate_commissions
 WHERE clawback_payout_id IS NOT NULL AND reversed_micros > 0;
