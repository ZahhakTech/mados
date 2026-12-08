-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

UPDATE tenancy.provider_connections c SET module = 'wallet' WHERE c.module IS NULL AND c.ref = 'platform:' || c.account_id::text;
