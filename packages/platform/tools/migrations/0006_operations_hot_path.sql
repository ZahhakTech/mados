-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION tool_operation_in_scope(p_account uuid, p_sub uuid, p_kind text, p_id text) RETURNS boolean
  LANGUAGE plpgsql
  STABLE PARALLEL SAFE
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
BEGIN
  RETURN coalesce(p_account = t.account_id
    AND (p_sub = ANY (t.sub_account_ids) OR (p_sub IS NULL AND t.sub_account_id IS NULL))
    AND p_kind = t.principal_kind
    AND p_id = t.principal_id, false);
END
$$;

ALTER POLICY app_own_operations ON tool_operations
  USING (account_id = tenancy.account_id() AND tool_operation_in_scope(account_id, sub_account_id, principal_kind, principal_id))
  WITH CHECK (account_id = tenancy.account_id() AND tool_operation_in_scope(account_id, sub_account_id, principal_kind, principal_id));

ALTER TABLE tool_operations
  DROP CONSTRAINT tool_operations_account_id_fkey,
  DROP CONSTRAINT tool_operations_sub_account_id_account_id_fkey;
ALTER TABLE tool_operations SET (fillfactor = 70);
