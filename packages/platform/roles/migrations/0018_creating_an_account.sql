-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE OR REPLACE FUNCTION permissions.caller_may(p_module text, p_action text) RETURNS boolean
  LANGUAGE plpgsql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_xact xid8;
BEGIN
  IF permissions.caller_role_may(p_module, p_action) THEN
    RETURN true;
  END IF;
  IF coalesce(current_setting('tenancy.created_account', true), '') <> ''
     AND tenancy.created_account() IS NOT DISTINCT FROM (tenancy.current()).account_id THEN
    RETURN true;
  END IF;
  v_xact := pg_current_xact_id_if_assigned();
  IF v_xact IS NULL THEN
    RETURN false;
  END IF;
  RETURN EXISTS (
    SELECT 1 FROM tenancy.included_claims c
      JOIN public.tool_rights r ON r.tool = c.tool AND r.module = p_module AND r.action = p_action
     WHERE c.backend = pg_backend_pid() AND c.xact = v_xact AND c.place = tenancy.claim_place(tenancy.current()));
END
$$;
