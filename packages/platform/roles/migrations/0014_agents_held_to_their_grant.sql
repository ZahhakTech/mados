-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION permissions.tools_take(p_tools text[], p_module text, p_action text) RETURNS boolean
  LANGUAGE plpgsql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  RETURN p_tools IS NULL
    OR EXISTS (SELECT 1 FROM public.tool_rights r WHERE r.tool = ANY (p_tools) AND r.module = p_module AND r.action = p_action);
END
$$;
REVOKE ALL ON FUNCTION permissions.tools_take(text[], text, text) FROM PUBLIC;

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
  v_role uuid;
  v_tools text[];
BEGIN
  IF t.account_id IS NULL OR t.principal_id IS NULL THEN
    RETURN false;
  END IF;
  IF t.principal_kind = 'system' THEN
    RETURN t.sub_account_id IS NOT NULL;
  END IF;
  IF t.principal_kind = 'user' AND t.on_behalf_of IS NULL THEN
    RETURN t.principal_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' AND permissions.user_may(t.principal_id::uuid, p_module, p_action);
  END IF;
  IF t.principal_kind IN ('connected-assistant', 'in-app-assistant', 'routine') THEN
    SELECT g.tools INTO v_tools FROM tenancy.claimed_grant() g;
    RETURN FOUND AND t.on_behalf_of ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      AND permissions.user_may(t.on_behalf_of::uuid, p_module, p_action)
      AND permissions.tools_take(v_tools, p_module, p_action);
  END IF;
  IF t.principal_kind = 'workflow' AND t.principal_id ~* '^client-plan:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    SELECT p.set_up_built_in, p.set_up_role_id::text INTO v_kind, v_capped FROM public.client_plans p
     WHERE p.account_id = t.account_id AND p.id = substr(t.principal_id, 13)::uuid AND p.deleted_at IS NULL;
    RETURN FOUND AND (v_kind IS NOT NULL OR v_capped IS NOT NULL)
      AND permissions.role_allows(v_kind, v_capped::uuid, t.account_id, p_module, p_action);
  END IF;
  IF t.principal_kind IN ('workflow', 'workflow-ai-step') THEN
    SELECT w.built_in, w.role_id, w.tools INTO v_kind, v_role, v_tools FROM permissions.workflow_role() w;
    RETURN FOUND AND (v_kind IS NOT NULL OR v_role IS NOT NULL) AND permissions.role_allows(v_kind, v_role, t.account_id, p_module, p_action)
      AND permissions.tools_take(v_tools, p_module, p_action);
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
