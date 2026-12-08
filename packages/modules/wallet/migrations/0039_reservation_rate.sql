-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE wallet.reservation ADD COLUMN rebill_per_usd_n bigint;
ALTER TABLE wallet.reservation ADD COLUMN rebill_per_usd_d bigint;
