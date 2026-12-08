-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

DROP FUNCTION permissions.workflow_role();

CREATE FUNCTION permissions.workflow_role(OUT built_in text, OUT role_id uuid) RETURNS SETOF record
  LANGUAGE plpgsql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_workflow text;
BEGIN
  IF t.account_id IS NULL OR t.sub_account_id IS NULL OR t.principal_kind IS NULL OR t.principal_kind NOT IN ('workflow', 'workflow-ai-step') THEN
    RETURN;
  END IF;
  v_workflow := CASE t.principal_kind WHEN 'workflow' THEN t.principal_id ELSE split_part(t.principal_id, '/', 1) END;
  IF v_workflow IS NULL OR v_workflow !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RETURN;
  END IF;
  RETURN QUERY
    SELECT CASE WHEN v.publisher_role ->> 'builtIn' IN ('owner', 'admin', 'user') THEN v.publisher_role ->> 'builtIn' END,
           CASE WHEN v.publisher_role ->> 'roleId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN (v.publisher_role ->> 'roleId')::uuid END
      FROM (SELECT w.publisher_role, w.sub_account_id FROM engine.workflow_version w
             WHERE w.account_id = t.account_id AND w.workflow_id = v_workflow::uuid
             ORDER BY w.version DESC LIMIT 1) v
     WHERE (v.sub_account_id IS NULL OR v.sub_account_id = t.sub_account_id)
       AND v.publisher_role -> 'grant' IS NULL;
END
$$;
REVOKE ALL ON FUNCTION permissions.workflow_role() FROM PUBLIC;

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
   WHERE w.built_in IS NOT NULL OR w.role_id IS NOT NULL;
END
$$;
