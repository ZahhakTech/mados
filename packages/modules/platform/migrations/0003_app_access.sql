-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO tenancy.app_access (account_id, app_id, whole_account, sub_account_ids, revoked_at)
SELECT o.account_id,
       o.id,
       jsonb_typeof(o.data -> 'subAccountIds') IS DISTINCT FROM 'array',
       CASE WHEN jsonb_typeof(o.data -> 'subAccountIds') = 'array'
            THEN ARRAY(SELECT s::uuid FROM jsonb_array_elements_text(o.data -> 'subAccountIds') s)
            ELSE '{}'::uuid[] END,
       CASE WHEN (o.kind = 'key' AND o.data ->> 'status' = 'revoked') OR (o.kind = 'app' AND o.data ->> 'status' = 'uninstalled') THEN now() END
FROM platform_objects o
WHERE o.kind IN ('key', 'app') AND o.deleted_at IS NULL
ON CONFLICT (account_id, app_id) DO NOTHING;
