-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE OR REPLACE FUNCTION permissions.caller_runs_tool_of(p_module text) RETURNS boolean
  LANGUAGE plpgsql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_xact xid8;
BEGIN
  v_xact := pg_current_xact_id_if_assigned();
  IF v_xact IS NULL THEN
    RETURN false;
  END IF;
  RETURN EXISTS (
    SELECT 1 FROM tenancy.call_claims c
      JOIN public.tool_rights r ON r.tool = c.tool AND r.own AND r.module = p_module
     WHERE c.backend = pg_backend_pid() AND c.xact = v_xact AND c.place = tenancy.claim_place(tenancy.current())
       AND permissions.caller_may_tool(c.tool));
END
$$;
REVOKE ALL ON FUNCTION permissions.caller_runs_tool_of(text) FROM PUBLIC;
