-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

UPDATE tenancy.provider_connections c SET module = 'conversations'
WHERE c.module IS NULL AND c.provider IN ('twilio', 'meta', 'telegram', 'tiktok') AND EXISTS (
  SELECT 1 FROM public.channel_accounts a
  WHERE a.account_id = c.account_id AND a.sub_account_id IS NOT DISTINCT FROM c.sub_account_id AND (a.id = c.id OR a.external_id = c.ref)
);
