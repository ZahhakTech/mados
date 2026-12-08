-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE affiliate_referrals ADD COLUMN version bigint NOT NULL DEFAULT 1 CHECK (version > 0);
ALTER TABLE affiliate_referrals ADD COLUMN self_referral boolean NOT NULL DEFAULT false;
ALTER TABLE affiliate_commissions ADD COLUMN version bigint NOT NULL DEFAULT 1 CHECK (version > 0);

CREATE INDEX affiliate_commissions_customer ON affiliate_commissions (sub_account_id, customer_contact_id) WHERE customer_contact_id IS NOT NULL;
