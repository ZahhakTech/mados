-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER POLICY app_in_scope_select ON public.client_settings
  USING (account_id = (SELECT tenancy.account_id()) AND ((SELECT tenancy.whole_account()) OR sub_account_id = ANY ((SELECT tenancy.sub_account_ids())::uuid[])));
ALTER POLICY app_in_scope_update ON public.client_settings
  USING (account_id = (SELECT tenancy.account_id()) AND ((SELECT tenancy.whole_account()) OR sub_account_id = ANY ((SELECT tenancy.sub_account_ids())::uuid[])));
