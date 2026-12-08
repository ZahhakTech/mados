-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

UPDATE tenancy.app_access a
   SET sub_account_id = o.sub_account_id,
       whole_account = false,
       sub_account_ids = CASE WHEN a.whole_account OR o.sub_account_id = ANY (a.sub_account_ids) THEN ARRAY[o.sub_account_id] ELSE '{}'::uuid[] END
  FROM platform_objects o
 WHERE o.account_id = a.account_id AND o.id = a.app_id AND o.kind IN ('key', 'app') AND o.sub_account_id IS NOT NULL;
