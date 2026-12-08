-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER POLICY app_in_scope ON activity_log
  WITH CHECK (account_id = tenancy.account_id() AND (
    sub_account_id = ANY (tenancy.sub_account_ids())
    OR (sub_account_id IS NULL AND tenancy.sub_account_id() IS NULL))
    AND principal_kind = tenancy.principal_kind()
    AND principal_id = tenancy.principal_id()
    AND on_behalf_of IS NOT DISTINCT FROM tenancy.on_behalf_of());
