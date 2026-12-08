-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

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
  IF NOT permissions.caller_may_tool('workflows.publish') THEN
    RAISE EXCEPTION 'only a caller who may publish Workflows publishes a version' USING ERRCODE = 'insufficient_privilege';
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

CREATE OR REPLACE FUNCTION engine.grant_revoked(p_grant text) RETURNS integer
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_marked integer;
BEGIN
  IF t.account_id IS NULL OR NOT permissions.caller_may_tool('grants.revoke') THEN
    RAISE EXCEPTION 'only a caller who may revoke Grants marks their versions' USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE engine.workflow_version w SET grant_revoked_at = now()
   WHERE w.account_id = t.account_id AND w.publisher_role -> 'grant' ->> 'id' = p_grant AND w.grant_revoked_at IS NULL
     AND (w.sub_account_id = ANY (t.sub_account_ids) OR (w.sub_account_id IS NULL AND t.sub_account_id IS NULL));
  GET DIAGNOSTICS v_marked = ROW_COUNT;
  RETURN v_marked;
END
$$;

CREATE OR REPLACE FUNCTION engine.move_enrollments(p_ids uuid[], p_step text) RETURNS SETOF uuid
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
BEGIN
  IF t.account_id IS NULL THEN
    RAISE EXCEPTION 'an Enrollment is moved inside a tenant transaction' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF t.principal_kind IS DISTINCT FROM 'system' THEN
    IF NOT permissions.caller_may_tool('workflows.approvals.decide') THEN
      RAISE EXCEPTION 'only a caller who may decide an approval step, or the platform''s own job, moves an Enrollment' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF EXISTS (
      SELECT 1 FROM engine.pending p
        JOIN engine.workflow_version v ON v.account_id = p.account_id AND v.id = p.workflow_version_id
        CROSS JOIN LATERAL (SELECT v.definition -> 'steps' -> p.step AS s) here
       WHERE p.account_id = t.account_id AND p.sub_account_id = ANY (t.sub_account_ids)
         AND p.enrollment_id = ANY (p_ids) AND p.send_state = 0
         AND NOT EXISTS (
           SELECT 1 FROM jsonb_array_elements(v.definition -> 'steps') w
            WHERE w ->> 'kind' = 'wait' AND w ? 'until' AND w ->> 'next' = p_step
              AND (here.s ->> 'id' IN (p_step, w ->> 'id') OR here.s ->> 'next' = w ->> 'id'
                   OR EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(here.s -> 'branches') = 'array' THEN here.s -> 'branches' ELSE '[]'::jsonb END) b
                               WHERE b ->> 'next' = w ->> 'id')))
    ) THEN
      RAISE EXCEPTION 'only the platform''s own job moves an Enrollment past a step; a person''s act has it look again now' USING ERRCODE = 'insufficient_privilege';
    END IF;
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

CREATE FUNCTION engine.job_is_callers(p_account uuid, p_job uuid) RETURNS boolean
  LANGUAGE plpgsql STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  j record;
BEGIN
  IF t.account_id IS NULL OR t.account_id IS DISTINCT FROM p_account THEN
    RETURN false;
  END IF;
  SELECT x.principal_kind, x.principal_id, x.on_behalf_of, x.started_by INTO j FROM engine.jobs x WHERE x.account_id = p_account AND x.id = p_job;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  IF j.principal_kind = t.principal_kind AND j.principal_id = t.principal_id AND j.on_behalf_of IS NOT DISTINCT FROM t.on_behalf_of THEN
    RETURN true;
  END IF;
  RETURN permissions.caller_may_tool(j.started_by)
    AND NOT EXISTS (SELECT 1 FROM engine.job_items i WHERE i.account_id = p_account AND i.job_id = p_job AND NOT (i.sub_account_id = ANY (t.sub_account_ids)));
END
$$;
REVOKE ALL ON FUNCTION engine.job_is_callers(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION engine.job_is_callers(uuid, uuid) TO mados_app;

DROP POLICY app_read ON engine.jobs;
DROP POLICY app_read ON engine.job_items;
CREATE POLICY app_read ON engine.jobs FOR SELECT TO mados_app
  USING (account_id = tenancy.account_id() AND tenancy.sub_account_id() IS NULL AND engine.job_is_callers(account_id, id));
CREATE POLICY app_read ON engine.job_items FOR SELECT TO mados_app
  USING (account_id = tenancy.account_id() AND tenancy.sub_account_id() IS NULL AND sub_account_id = ANY (tenancy.sub_account_ids())
         AND engine.job_is_callers(account_id, job_id));

CREATE OR REPLACE FUNCTION engine.job_start(
  p_id uuid, p_kind text, p_step_tool text, p_started_by text, p_entry uuid, p_surface text, p_permission_version bigint,
  p_perm_module text, p_perm_action text, p_data jsonb, p_sub_accounts uuid[], p_retry_of uuid
) RETURNS integer
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_attempt integer := 1;
BEGIN
  IF t.account_id IS NULL OR t.sub_account_id IS NOT NULL OR t.principal_kind IS NULL THEN
    RAISE EXCEPTION 'a job is started at Account scope' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT permissions.caller_may_tool(p_started_by) THEN
    RAISE EXCEPTION 'only a caller who may call % starts its job', p_started_by USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.tool_rights r WHERE r.tool = p_started_by AND r.own AND r.module = p_perm_module AND r.action = p_perm_action) THEN
    RAISE EXCEPTION 'a job asks the right of the tool that starts it' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF coalesce(cardinality(p_sub_accounts), 0) = 0
     OR (SELECT count(DISTINCT s) FROM unnest(p_sub_accounts) s) <> cardinality(p_sub_accounts)
     OR EXISTS (SELECT 1 FROM unnest(p_sub_accounts) s WHERE NOT (s = ANY (t.sub_account_ids))) THEN
    RAISE EXCEPTION 'a job runs over distinct Sub-accounts the caller reaches' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_retry_of IS NOT NULL THEN
    IF NOT engine.job_is_callers(t.account_id, p_retry_of)
       OR EXISTS (SELECT 1 FROM engine.job_items i WHERE i.account_id = t.account_id AND i.job_id = p_retry_of AND i.status = 'pending' AND NOT (i.sub_account_id = ANY (t.sub_account_ids))) THEN
      RAISE EXCEPTION 'job % is not a job of this kind here', p_retry_of USING ERRCODE = 'no_data_found';
    END IF;
    UPDATE engine.jobs j SET status = CASE WHEN j.status IN ('running', 'paused') THEN 'stopped' ELSE j.status END, updated_at = now()
     WHERE j.account_id = t.account_id AND j.id = p_retry_of AND j.kind = p_kind
     RETURNING j.attempt + 1 INTO v_attempt;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'job % is not a job of this kind here', p_retry_of USING ERRCODE = 'no_data_found';
    END IF;
  END IF;
  INSERT INTO engine.jobs (account_id, id, kind, step_tool, started_by, entry_id, principal_kind, principal_id, on_behalf_of,
    permission_version, surface, perm_module, perm_action, status, attempt, retry_of, data)
  VALUES (t.account_id, p_id, p_kind, p_step_tool, p_started_by, p_entry, t.principal_kind, t.principal_id, t.on_behalf_of,
    p_permission_version, p_surface, p_perm_module, p_perm_action, 'running', v_attempt, p_retry_of, coalesce(p_data, '{}'));
  INSERT INTO engine.job_items (account_id, job_id, position, sub_account_id, status)
  SELECT t.account_id, p_id, (s.n - 1)::integer, s.id, 'pending' FROM unnest(p_sub_accounts) WITH ORDINALITY AS s(id, n);
  RETURN v_attempt;
END
$$;

CREATE OR REPLACE FUNCTION engine.job_control(p_job uuid, p_action text, OUT was text, OUT became text)
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  j engine.jobs%ROWTYPE;
BEGIN
  IF t.account_id IS NULL OR t.sub_account_id IS NOT NULL THEN
    RAISE EXCEPTION 'a job is controlled at Account scope' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT * INTO j FROM engine.jobs x WHERE x.account_id = t.account_id AND x.id = p_job FOR UPDATE;
  IF NOT FOUND OR NOT engine.job_is_callers(t.account_id, p_job) THEN
    RAISE EXCEPTION 'no job % here', p_job USING ERRCODE = 'no_data_found';
  END IF;
  was := j.status;
  became := CASE
    WHEN p_action = 'pause' AND j.status = 'running' THEN 'paused'
    WHEN p_action = 'resume' AND j.status = 'paused' THEN 'running'
    WHEN p_action = 'stop' AND j.status IN ('running', 'paused') THEN 'stopped'
    ELSE j.status
  END;
  IF p_action NOT IN ('pause', 'resume', 'stop') THEN
    RAISE EXCEPTION 'a job is paused, resumed or stopped' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF became <> was THEN
    UPDATE engine.jobs x SET status = became, updated_at = now(), claimed_until = CASE WHEN became = 'running' THEN NULL ELSE x.claimed_until END
     WHERE x.account_id = t.account_id AND x.id = p_job;
  END IF;
END
$$;
