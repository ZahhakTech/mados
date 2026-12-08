-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE OR REPLACE FUNCTION wallet.offered_sub_account_settled(p_sub_account_id uuid) RETURNS boolean
  LANGUAGE sql STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT CASE
      WHEN tenancy.account_id() IS NULL OR tenancy.sub_account_id() IS NOT NULL THEN NULL
      WHEN tenancy.principal_kind() NOT IN ('user', 'connected-assistant', 'in-app-assistant', 'routine') THEN NULL
      WHEN NOT EXISTS (
        SELECT 1 FROM public.account_user_roles r
        WHERE r.account_id = tenancy.account_id() AND r.built_in = 'owner'
          AND r.user_id::text = CASE WHEN tenancy.principal_kind() = 'user' THEN tenancy.principal_id() ELSE tenancy.on_behalf_of() END
      ) THEN NULL
      WHEN (p_sub_account_id = ANY (tenancy.sub_account_ids())) IS NOT TRUE AND NOT EXISTS (
        SELECT 1 FROM tenancy.sub_account_moves m WHERE m.sub_account_id = p_sub_account_id AND m.to_account_id = tenancy.account_id()
      ) THEN NULL
      ELSE NOT EXISTS (
        SELECT 1 FROM wallet.balance_row b JOIN public.sub_accounts sa ON sa.id = b.sub_account_id AND sa.account_id = b.account_id
        WHERE b.sub_account_id = p_sub_account_id AND b.kind = 'sub_wallet' AND (b.available <> 0 OR b.reserved <> 0)
      )
    END
  $$;
