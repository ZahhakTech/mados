-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE payments.subscriptions ADD COLUMN coupon_from int NOT NULL DEFAULT 0 CHECK (coupon_from >= 0);
GRANT INSERT (coupon_from), UPDATE (coupon_from) ON payments.subscriptions TO mados_app;
