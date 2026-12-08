-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION permissions.role_allows(p_built_in text, p_role uuid, p_account uuid, p_module text, p_action text) RETURNS boolean
  LANGUAGE sql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT CASE
      WHEN p_built_in IN ('owner', 'admin') THEN true
      WHEN p_built_in = 'user' THEN p_action <> 'manage-settings' AND p_module <> ALL (ARRAY['roles', 'users', 'keys', 'apps', 'operator-access'])
      WHEN p_role IS NULL THEN false
      ELSE EXISTS (SELECT 1 FROM public.roles x WHERE x.account_id = p_account AND x.id = p_role AND x.deleted_at IS NULL AND p_module || ':' || p_action = ANY (x.rights))
    END
  $$;
REVOKE ALL ON FUNCTION permissions.role_allows(text, uuid, uuid, text, text) FROM PUBLIC;

CREATE FUNCTION permissions.user_may(p_user uuid, p_module text, p_action text) RETURNS boolean
  LANGUAGE plpgsql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_built text;
  v_role uuid;
BEGIN
  IF t.account_id IS NULL OR p_user IS NULL
     OR NOT EXISTS (SELECT 1 FROM public.users u WHERE u.account_id = t.account_id AND u.id = p_user AND u.deactivated_at IS NULL) THEN
    RETURN false;
  END IF;
  IF t.sub_account_id IS NOT NULL THEN
    SELECT r.built_in, r.role_id INTO v_built, v_role FROM public.sub_account_user_roles r
     WHERE r.sub_account_id = t.sub_account_id AND r.account_id = t.account_id AND r.user_id = p_user;
  END IF;
  IF t.sub_account_id IS NULL OR NOT FOUND THEN
    SELECT r.built_in, r.role_id INTO v_built, v_role FROM public.account_user_roles r
     WHERE r.account_id = t.account_id AND r.user_id = p_user;
    IF NOT FOUND THEN
      RETURN false;
    END IF;
  END IF;
  RETURN permissions.role_allows(v_built, v_role, t.account_id, p_module, p_action);
END
$$;
REVOKE ALL ON FUNCTION permissions.user_may(uuid, text, text) FROM PUBLIC;

CREATE FUNCTION permissions.caller_may(p_module text, p_action text) RETURNS boolean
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
