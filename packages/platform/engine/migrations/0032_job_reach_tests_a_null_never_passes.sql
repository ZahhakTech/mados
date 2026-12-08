-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE OR REPLACE FUNCTION engine.job_is_callers(p_account uuid, p_job uuid) RETURNS boolean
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
    AND NOT EXISTS (SELECT 1 FROM engine.job_items i WHERE i.account_id = p_account AND i.job_id = p_job AND (i.sub_account_id = ANY (t.sub_account_ids)) IS NOT TRUE);
END
$$;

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
     OR EXISTS (SELECT 1 FROM unnest(p_sub_accounts) s WHERE (s = ANY (t.sub_account_ids)) IS NOT TRUE) THEN
    RAISE EXCEPTION 'a job runs over distinct Sub-accounts the caller reaches' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_retry_of IS NOT NULL THEN
    IF NOT engine.job_is_callers(t.account_id, p_retry_of)
       OR EXISTS (SELECT 1 FROM engine.job_items i WHERE i.account_id = t.account_id AND i.job_id = p_retry_of AND i.status = 'pending' AND (i.sub_account_id = ANY (t.sub_account_ids)) IS NOT TRUE) THEN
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
