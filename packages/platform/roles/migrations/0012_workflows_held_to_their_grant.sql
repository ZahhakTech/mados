-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

DROP FUNCTION permissions.workflow_role();

CREATE FUNCTION permissions.workflow_role(OUT built_in text, OUT role_id uuid, OUT granted boolean, OUT tools text[]) RETURNS SETOF record
  LANGUAGE plpgsql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_workflow text;
  v_step text;
  v record;
BEGIN
  IF t.account_id IS NULL OR t.sub_account_id IS NULL OR t.principal_kind IS NULL OR t.principal_kind NOT IN ('workflow', 'workflow-ai-step') THEN
    RETURN;
  END IF;
  v_workflow := CASE t.principal_kind WHEN 'workflow' THEN t.principal_id ELSE split_part(t.principal_id, '/', 1) END;
  IF v_workflow IS NULL OR v_workflow !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RETURN;
  END IF;
  SELECT w.publisher_role, w.definition, w.grant_revoked_at INTO v FROM engine.workflow_version w
   WHERE w.account_id = t.account_id AND w.workflow_id = v_workflow::uuid
     AND (w.sub_account_id IS NULL OR w.sub_account_id = t.sub_account_id)
   ORDER BY w.version DESC LIMIT 1;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  built_in := CASE WHEN v.publisher_role ->> 'builtIn' IN ('owner', 'admin', 'user') THEN v.publisher_role ->> 'builtIn' END;
  role_id := CASE WHEN v.publisher_role ->> 'roleId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN (v.publisher_role ->> 'roleId')::uuid END;
  granted := jsonb_typeof(v.publisher_role -> 'grant') = 'object';
  IF t.principal_kind = 'workflow-ai-step' THEN
    v_step := split_part(t.principal_id, '/', 2);
    SELECT CASE WHEN e.s -> 'agent' -> 'tools' = to_jsonb('all'::text) THEN NULL
                ELSE ARRAY(SELECT jsonb_array_elements_text(CASE WHEN jsonb_typeof(e.s -> 'agent' -> 'tools') = 'array' THEN e.s -> 'agent' -> 'tools' ELSE '[]'::jsonb END)) END
      INTO tools
      FROM jsonb_array_elements(v.definition -> 'steps') WITH ORDINALITY AS e(s, ord)
     WHERE coalesce(e.s ->> 'id', (e.ord - 1)::text) = v_step AND e.s ->> 'kind' = 'tool' AND jsonb_typeof(e.s -> 'agent') = 'object'
     LIMIT 1;
    IF NOT FOUND THEN
      RETURN;
    END IF;
  ELSIF granted THEN
    IF v.grant_revoked_at IS NOT NULL THEN
      RETURN;
    END IF;
    tools := CASE WHEN v.publisher_role -> 'grant' -> 'tools' = to_jsonb('all'::text) THEN NULL
                  ELSE ARRAY(SELECT jsonb_array_elements_text(CASE WHEN jsonb_typeof(v.publisher_role -> 'grant' -> 'tools') = 'array' THEN v.publisher_role -> 'grant' -> 'tools' ELSE '[]'::jsonb END)) END;
  END IF;
  RETURN NEXT;
END
$$;
REVOKE ALL ON FUNCTION permissions.workflow_role() FROM PUBLIC;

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
  IF t.principal_kind IN ('workflow', 'workflow-ai-step') THEN
    SELECT w.built_in, w.role_id, w.tools INTO v_kind, v_role, v_tools FROM permissions.workflow_role() w;
    RETURN FOUND AND (v_kind IS NOT NULL OR v_role IS NOT NULL) AND permissions.role_allows(v_kind, v_role, t.account_id, p_module, p_action)
      AND (v_tools IS NULL OR EXISTS (SELECT 1 FROM public.tool_rights r WHERE r.tool = ANY (v_tools) AND r.module = p_module AND r.action = p_action));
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

CREATE OR REPLACE FUNCTION tenancy.caller_role(OUT built_in text, OUT role_id uuid) RETURNS SETOF record
  LANGUAGE plpgsql STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
BEGIN
  IF t.account_id IS NULL OR t.principal_kind IS NULL OR t.principal_kind NOT IN ('workflow', 'workflow-ai-step') THEN
    RETURN;
  END IF;
  IF t.principal_kind = 'workflow' AND t.principal_id ~* '^client-plan:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RETURN QUERY SELECT p.set_up_built_in, p.set_up_role_id FROM public.client_plans p
     WHERE p.account_id = t.account_id AND p.id = substr(t.principal_id, 13)::uuid AND p.deleted_at IS NULL
       AND (p.set_up_built_in IS NOT NULL OR p.set_up_role_id IS NOT NULL);
    RETURN;
  END IF;
  RETURN QUERY SELECT w.built_in, w.role_id FROM permissions.workflow_role() w
   WHERE NOT w.granted AND (w.built_in IS NOT NULL OR w.role_id IS NOT NULL);
END
$$;
