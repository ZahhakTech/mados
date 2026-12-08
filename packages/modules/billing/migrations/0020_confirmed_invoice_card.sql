-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE billing.payments ADD COLUMN paid_with jsonb;
CREATE INDEX billing_payments_invoice ON billing.payments (account_id, invoice_id);
