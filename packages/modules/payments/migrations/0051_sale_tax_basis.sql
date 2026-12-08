-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE payments.subscriptions ADD COLUMN tax_basis jsonb CHECK (tax_basis IS NULL OR jsonb_typeof(tax_basis) = 'object');
GRANT INSERT (tax_basis), UPDATE (tax_basis) ON payments.subscriptions TO mados_app;

ALTER TABLE payments.payments ADD COLUMN tax_micros bigint NOT NULL DEFAULT 0 CHECK (tax_micros >= 0 AND tax_micros <= amount_micros);
