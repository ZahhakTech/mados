-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

SELECT tenancy.account_rows_policies('phone.objects',
  'account_id = tenancy.account_id() AND (sub_account_id = ANY (tenancy.sub_account_ids()) OR sub_account_id IS NULL)', true);
