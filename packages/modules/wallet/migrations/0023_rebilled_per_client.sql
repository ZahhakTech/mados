-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

alter table wallet.reservation add column rebill_bps integer check (rebill_bps is null or rebill_bps >= 10000);

delete from wallet.agency_price;
