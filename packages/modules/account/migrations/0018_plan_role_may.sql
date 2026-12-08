-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION account_plan_role_may(p_plan uuid, p_module text, p_action text) RETURNS boolean
  LANGUAGE plpgsql STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_built text;
  v_role uuid;
BEGIN
  SELECT p.set_up_built_in, p.set_up_role_id INTO v_built, v_role FROM public.client_plans p
   WHERE p.account_id = t.account_id AND p.id = p_plan AND p.deleted_at IS NULL;
  IF NOT FOUND OR (v_built IS NULL AND v_role IS NULL) THEN
    RETURN false;
  END IF;
  RETURN permissions.role_allows(v_built, v_role, t.account_id, p_module, p_action);
END
$$;
REVOKE ALL ON FUNCTION account_plan_role_may(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION account_plan_role_may(uuid, text, text) TO mados_app;
