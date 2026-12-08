-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE payments.payments ADD COLUMN provider_key text;
CREATE UNIQUE INDEX payments_by_provider_key ON payments.payments (account_id, payment_account_id, provider_key) WHERE provider_key IS NOT NULL;
ALTER TABLE payments.refunds ADD COLUMN provider_key text;
CREATE UNIQUE INDEX refunds_by_provider_key ON payments.refunds (account_id, payment_account_id, provider_key) WHERE provider_key IS NOT NULL;
