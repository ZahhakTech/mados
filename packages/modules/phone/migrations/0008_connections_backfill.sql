-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

UPDATE tenancy.provider_connections c SET module = 'phone'
WHERE c.module IS NULL AND EXISTS (
  SELECT 1 FROM phone.objects o WHERE o.account_id = c.account_id AND o.kind = 'carrier-account' AND o.data ->> 'connectionId' = c.id::text
);
