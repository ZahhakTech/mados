-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE engine.workflow_version ADD COLUMN grant_revoked_at timestamptz;

CREATE OR REPLACE FUNCTION engine.publish_version(
  p_workflow uuid, p_id uuid, p_definition jsonb, p_trigger text, p_role jsonb, p_user uuid
) RETURNS integer
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_user text := CASE
    WHEN t.principal_kind = 'user' AND t.on_behalf_of IS NULL THEN t.principal_id
    WHEN t.principal_kind IN ('connected-assistant', 'in-app-assistant', 'routine') THEN t.on_behalf_of
  END;
  v_built text;
  v_role uuid;
  v_found boolean := false;
  v_authority jsonb;
  v_tools jsonb;
BEGIN
  IF t.account_id IS NULL THEN
    RAISE EXCEPTION 'publishing runs inside a tenant transaction' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF v_user IS NOT NULL THEN
    IF v_user !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      RAISE EXCEPTION 'the publisher is not a User' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF t.sub_account_id IS NOT NULL THEN
      SELECT r.built_in, r.role_id INTO v_built, v_role FROM public.sub_account_user_roles r
       WHERE r.sub_account_id = t.sub_account_id AND r.account_id = t.account_id AND r.user_id = v_user::uuid;
      v_found := FOUND;
    END IF;
    IF NOT v_found THEN
      SELECT r.built_in, r.role_id INTO v_built, v_role FROM public.account_user_roles r
       WHERE r.account_id = t.account_id AND r.user_id = v_user::uuid;
      v_found := FOUND;
    END IF;
  ELSE
    SELECT c.built_in, c.role_id INTO v_built, v_role FROM tenancy.caller_role() c;
    v_found := FOUND;
  END IF;
  IF NOT v_found OR (v_built IS NULL AND v_role IS NULL) THEN
    RAISE EXCEPTION 'only a caller with a Role here publishes a workflow' USING ERRCODE = 'insufficient_privilege';
  END IF;
  v_authority := CASE WHEN v_built IS NOT NULL THEN jsonb_build_object('builtIn', v_built) ELSE jsonb_build_object('roleId', v_role) END;
  IF t.principal_kind IN ('connected-assistant', 'in-app-assistant', 'routine') THEN
    SELECT CASE WHEN g.tools IS NULL THEN to_jsonb('all'::text) ELSE to_jsonb(g.tools) END INTO v_tools
      FROM tenancy.claimed_grant() g WHERE g.id = t.principal_id;
    v_authority := v_authority || jsonb_build_object('grant', jsonb_build_object('kind', t.principal_kind, 'id', t.principal_id, 'tools', coalesce(v_tools, '[]'::jsonb)));
  END IF;
  IF (p_role ->> 'builtIn') IS DISTINCT FROM (v_authority ->> 'builtIn')
     OR (p_role ->> 'roleId') IS DISTINCT FROM (v_authority ->> 'roleId')
     OR (p_role -> 'grant' ->> 'kind') IS DISTINCT FROM (v_authority -> 'grant' ->> 'kind')
     OR (p_role -> 'grant' ->> 'id') IS DISTINCT FROM (v_authority -> 'grant' ->> 'id')
     OR p_user::text IS DISTINCT FROM v_user THEN
    RAISE EXCEPTION 'a workflow is published with its publisher''s own Role, User and Grant' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN engine.publish(t.sub_account_id, t.account_id, p_workflow, p_id, p_definition, p_trigger, v_authority,
                        CASE WHEN v_user IS NULL THEN NULL ELSE v_user::uuid END);
END
$$;

CREATE FUNCTION engine.grant_revoked(p_grant text) RETURNS integer
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_marked integer;
BEGIN
  IF t.account_id IS NULL THEN
    RAISE EXCEPTION 'a Grant is revoked inside a tenant transaction' USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE engine.workflow_version w SET grant_revoked_at = now()
   WHERE w.account_id = t.account_id AND w.publisher_role -> 'grant' ->> 'id' = p_grant AND w.grant_revoked_at IS NULL;
  GET DIAGNOSTICS v_marked = ROW_COUNT;
  RETURN v_marked;
END
$$;
REVOKE ALL ON FUNCTION engine.grant_revoked(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION engine.grant_revoked(text) TO mados_app;

CREATE OR REPLACE FUNCTION engine.move_enrollments(p_ids uuid[], p_step text) RETURNS SETOF uuid
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
BEGIN
  IF t.account_id IS NULL OR NOT (t.principal_kind = 'system' OR permissions.caller_may('workflows', 'view')) THEN
    RAISE EXCEPTION 'only a caller who may view Workflows, or the platform''s own job, moves an Enrollment' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN QUERY
  UPDATE engine.pending p
     SET step = s.idx,
         state = CASE WHEN p.state = 3 THEN 3 ELSE 0 END,
         held_from = CASE WHEN p.state = 3 THEN 0 ELSE NULL END,
         run_at = now(), attempts = 0, last_error = NULL, fence = p.fence + 1,
         lease_until = '-infinity', lease_owner = NULL
    FROM engine.workflow_version v
    CROSS JOIN LATERAL (
      SELECT (e.ord - 1)::smallint AS idx
        FROM jsonb_array_elements(v.definition -> 'steps') WITH ORDINALITY AS e(s, ord)
       WHERE e.s ->> 'id' = p_step
       LIMIT 1
    ) s
   WHERE p.account_id = t.account_id AND p.sub_account_id = ANY (t.sub_account_ids)
     AND p.enrollment_id = ANY (p_ids) AND p.send_state = 0
     AND v.account_id = p.account_id AND v.id = p.workflow_version_id
  RETURNING p.enrollment_id;
END
$$;
REVOKE ALL ON FUNCTION engine.move_enrollments(uuid[], text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION engine.move_enrollments(uuid[], text) TO mados_app;
