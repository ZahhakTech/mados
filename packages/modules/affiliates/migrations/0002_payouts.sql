-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE affiliate_payouts ADD COLUMN operation_key text CHECK (operation_key IS NULL OR char_length(operation_key) BETWEEN 1 AND 300);
ALTER TABLE affiliate_payouts ADD COLUMN clawback_micros bigint NOT NULL DEFAULT 0 CHECK (clawback_micros >= 0);
ALTER TABLE affiliate_payouts ADD COLUMN payments_payout_id uuid;
CREATE UNIQUE INDEX affiliate_payouts_operation ON affiliate_payouts (sub_account_id, operation_key) WHERE operation_key IS NOT NULL;
CREATE INDEX affiliate_payouts_pending ON affiliate_payouts (sub_account_id, status) WHERE status = 'pending';

ALTER TABLE affiliate_commissions ADD COLUMN clawback_payout_id uuid;
ALTER TABLE affiliate_commissions ADD CONSTRAINT affiliate_commissions_clawback_fk FOREIGN KEY (sub_account_id, account_id, clawback_payout_id) REFERENCES affiliate_payouts (sub_account_id, account_id, id);
CREATE INDEX affiliate_commissions_clawback ON affiliate_commissions (sub_account_id, affiliate_id) WHERE status = 'paid' AND reversed_micros > 0 AND clawback_payout_id IS NULL;
