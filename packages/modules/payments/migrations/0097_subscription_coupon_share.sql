-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE payments.subscriptions ADD COLUMN coupon_off_micros bigint CHECK (coupon_off_micros >= 0);
GRANT INSERT (coupon_off_micros), UPDATE (coupon_off_micros) ON payments.subscriptions TO mados_app;
