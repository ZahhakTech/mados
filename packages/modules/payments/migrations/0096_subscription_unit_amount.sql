-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE payments.subscriptions ADD COLUMN unit_amount_micros bigint CHECK (unit_amount_micros >= 0);
GRANT INSERT (unit_amount_micros), UPDATE (unit_amount_micros) ON payments.subscriptions TO mados_app;
