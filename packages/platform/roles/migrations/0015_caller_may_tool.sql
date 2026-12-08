-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION permissions.caller_may_tool(p_tool text) RETURNS boolean
  LANGUAGE plpgsql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_module text;
  v_action text;
BEGIN
  SELECT r.module, r.action INTO v_module, v_action FROM public.tool_rights r WHERE r.tool = p_tool AND r.own;
  RETURN FOUND AND permissions.caller_may(v_module, v_action);
END
$$;
REVOKE ALL ON FUNCTION permissions.caller_may_tool(text) FROM PUBLIC;
