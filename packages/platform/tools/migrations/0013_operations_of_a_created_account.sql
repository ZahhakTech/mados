-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION tool_operation_made_from(p_account uuid, p_sub uuid, p_kind text, p_id text) RETURNS boolean
  LANGUAGE plpgsql
  STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant;
BEGIN
  IF p_sub IS NOT NULL OR coalesce(current_setting('tenancy.created_from', true), '') = '' THEN
    RETURN false;
  END IF;
  t := tenancy.current();
  RETURN coalesce(p_account = tenancy.created_from() AND p_kind = t.principal_kind AND p_id = t.principal_id, false);
END
$$;

ALTER POLICY app_own_operations ON tool_operations
  USING (account_id = tenancy.account_id() AND tool_operation_in_scope(account_id, sub_account_id, principal_kind, principal_id)
         OR tool_operation_made_from(account_id, sub_account_id, principal_kind, principal_id))
  WITH CHECK (account_id = tenancy.account_id() AND tool_operation_in_scope(account_id, sub_account_id, principal_kind, principal_id)
              OR tool_operation_made_from(account_id, sub_account_id, principal_kind, principal_id));
