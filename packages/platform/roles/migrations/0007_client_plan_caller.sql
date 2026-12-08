-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE OR REPLACE FUNCTION permissions.caller_may(p_module text, p_action text) RETURNS boolean
  LANGUAGE plpgsql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_user text;
  v_kind text;
  v_data jsonb;
  v_capped text;
  v_scoped boolean;
BEGIN
  IF t.account_id IS NULL OR t.principal_id IS NULL THEN
    RETURN false;
  END IF;
  v_user := CASE
    WHEN t.principal_kind = 'user' AND t.on_behalf_of IS NULL THEN t.principal_id
    WHEN t.principal_kind IN ('connected-assistant', 'in-app-assistant', 'routine') THEN t.on_behalf_of
  END;
  IF v_user IS NOT NULL THEN
    RETURN v_user ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' AND permissions.user_may(v_user::uuid, p_module, p_action);
  END IF;
  IF t.principal_kind = 'workflow' AND t.principal_id ~* '^client-plan:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    SELECT p.set_up_built_in, p.set_up_role_id::text INTO v_kind, v_capped FROM public.client_plans p
     WHERE p.account_id = t.account_id AND p.id = substr(t.principal_id, 13)::uuid AND p.deleted_at IS NULL;
    RETURN FOUND AND (v_kind IS NOT NULL OR v_capped IS NOT NULL)
      AND permissions.role_allows(v_kind, v_capped::uuid, t.account_id, p_module, p_action);
  END IF;
  IF t.principal_kind <> 'app' OR t.principal_id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RETURN false;
  END IF;
  SELECT o.kind, o.data INTO v_kind, v_data FROM public.platform_objects o
   WHERE o.account_id = t.account_id AND o.id = t.principal_id::uuid AND o.kind IN ('key', 'app') AND o.deleted_at IS NULL;
  IF NOT FOUND OR v_data ->> 'status' IS DISTINCT FROM 'active' OR (v_data ->> 'approvedIn') IS DISTINCT FROM NULL AND v_data ->> 'approvedIn' <> t.account_id::text THEN
    RETURN false;
  END IF;
  IF v_kind = 'key' THEN
    v_scoped := v_data ->> 'kind' = 'master' OR coalesce(jsonb_exists(v_data -> 'rights' -> p_module, p_action), false);
  ELSE
    v_scoped := coalesce(jsonb_exists(v_data -> 'scopes', p_module || '.' || p_action), false);
  END IF;
  IF NOT v_scoped THEN
    RETURN false;
  END IF;
  v_capped := v_data ->> 'cappedByRoleId';
  IF v_capped IS NOT NULL THEN
    RETURN v_capped ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' AND permissions.role_allows(NULL, v_capped::uuid, t.account_id, p_module, p_action);
  END IF;
  v_user := coalesce(v_data ->> 'approvedBy', CASE v_kind WHEN 'key' THEN v_data ->> 'createdBy' ELSE v_data ->> 'installedBy' END);
  RETURN v_user ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' AND permissions.user_may(v_user::uuid, p_module, p_action);
END
$$;
REVOKE ALL ON FUNCTION permissions.caller_may(text, text) FROM PUBLIC;
CREATE FUNCTION tenancy.caller_may(p_module text, p_action text) RETURNS boolean
  LANGUAGE sql STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$ SELECT permissions.caller_may(p_module, p_action) $$;
REVOKE ALL ON FUNCTION tenancy.caller_may(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tenancy.caller_may(text, text) TO mados_app;

CREATE FUNCTION tenancy.caller_role(OUT built_in text, OUT role_id uuid) RETURNS SETOF record
  LANGUAGE plpgsql STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
BEGIN
  IF t.account_id IS NULL OR t.principal_kind IS DISTINCT FROM 'workflow'
     OR t.principal_id !~* '^client-plan:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RETURN;
  END IF;
  RETURN QUERY SELECT p.set_up_built_in, p.set_up_role_id FROM public.client_plans p
   WHERE p.account_id = t.account_id AND p.id = substr(t.principal_id, 13)::uuid AND p.deleted_at IS NULL
     AND (p.set_up_built_in IS NOT NULL OR p.set_up_role_id IS NOT NULL);
END
$$;
REVOKE ALL ON FUNCTION tenancy.caller_role() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tenancy.caller_role() TO mados_app;
