-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

SELECT tenancy.account_rows_policies('public.plan_signups',
  'account_id = tenancy.account_id() AND (tenancy.sub_account_id() IS NULL OR sub_account_id = tenancy.sub_account_id())', false);
