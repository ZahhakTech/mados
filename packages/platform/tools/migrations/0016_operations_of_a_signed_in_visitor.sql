-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION tool_operation_signed_in_from(p_account uuid, p_sub uuid, p_kind text, p_id text) RETURNS boolean
  LANGUAGE plpgsql
  STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF p_sub IS NOT NULL OR p_kind IS DISTINCT FROM 'visitor' OR coalesce(current_setting('tenancy.signed_in_from', true), '') = '' THEN
    RETURN false;
  END IF;
  RETURN coalesce(p_account = tenancy.account_id() AND p_id = tenancy.signed_in_from(), false);
END
$$;

ALTER POLICY app_own_operations ON tool_operations
  USING (account_id = tenancy.account_id() AND tool_operation_in_scope(account_id, sub_account_id, principal_kind, principal_id)
         OR tool_operation_made_from(account_id, sub_account_id, principal_kind, principal_id)
         OR tool_operation_signed_in_from(account_id, sub_account_id, principal_kind, principal_id))
  WITH CHECK (account_id = tenancy.account_id() AND tool_operation_in_scope(account_id, sub_account_id, principal_kind, principal_id)
              OR tool_operation_made_from(account_id, sub_account_id, principal_kind, principal_id)
              OR tool_operation_signed_in_from(account_id, sub_account_id, principal_kind, principal_id));
