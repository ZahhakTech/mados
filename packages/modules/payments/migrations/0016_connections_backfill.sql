-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

UPDATE tenancy.provider_connections c SET module = 'payments'
WHERE c.module IS NULL AND EXISTS (SELECT 1 FROM payments.accounts a WHERE a.account_id = c.account_id AND a.id::text = c.ref);
