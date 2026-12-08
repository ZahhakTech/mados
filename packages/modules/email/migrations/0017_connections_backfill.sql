-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

UPDATE tenancy.provider_connections c SET module = 'email'
WHERE c.module IS NULL AND c.sub_account_id IS NOT NULL AND c.ref = 'ses:' || c.sub_account_id::text;
UPDATE tenancy.provider_connections c SET module = 'email.mailbox'
WHERE c.module IS NULL AND c.ref ~ '^cred_ms_[a-z0-9]{24,64}$';
