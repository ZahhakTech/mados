-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE engine.jobs (
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  kind text NOT NULL CHECK (kind <> ''),
  step_tool text NOT NULL CHECK (step_tool <> ''),
  started_by text NOT NULL CHECK (started_by <> ''),
  entry_id uuid NOT NULL,
  principal_kind text NOT NULL,
  principal_id text NOT NULL,
  on_behalf_of text,
  permission_version bigint NOT NULL,
  surface text NOT NULL,
  perm_module text NOT NULL,
  perm_action text NOT NULL,
  status text NOT NULL CHECK (status IN ('running', 'paused', 'stopped', 'finished')),
  attempt integer NOT NULL DEFAULT 1 CHECK (attempt >= 1),
  retry_of uuid,
  data jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(data) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  claimed_until timestamptz,
  PRIMARY KEY (account_id, id),
  FOREIGN KEY (account_id, retry_of) REFERENCES engine.jobs (account_id, id)
);
CREATE INDEX jobs_running ON engine.jobs (created_at) WHERE status = 'running';

CREATE TABLE engine.job_items (
  account_id uuid NOT NULL,
  job_id uuid NOT NULL,
  position integer NOT NULL CHECK (position >= 0),
  sub_account_id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('pending', 'done', 'failed', 'skipped')),
  reason text,
  result jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(result) = 'object'),
  finished_at timestamptz,
  PRIMARY KEY (account_id, job_id, position),
  UNIQUE (account_id, job_id, sub_account_id),
  FOREIGN KEY (account_id, job_id) REFERENCES engine.jobs (account_id, id)
);

ALTER TABLE engine.jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE engine.jobs FORCE ROW LEVEL SECURITY;
ALTER TABLE engine.job_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE engine.job_items FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON engine.jobs TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY migrator_all ON engine.job_items TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_read ON engine.jobs FOR SELECT TO mados_app
  USING (account_id = tenancy.account_id() AND tenancy.sub_account_id() IS NULL);
CREATE POLICY app_read ON engine.job_items FOR SELECT TO mados_app
  USING (account_id = tenancy.account_id() AND tenancy.sub_account_id() IS NULL AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT ON engine.jobs, engine.job_items TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('engine.job_items', 'stays', 'A job''s progress in a Sub-account belongs to the job of the Account that ran it.');

CREATE FUNCTION engine.job_start(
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
  IF coalesce(cardinality(p_sub_accounts), 0) = 0
     OR (SELECT count(DISTINCT s) FROM unnest(p_sub_accounts) s) <> cardinality(p_sub_accounts)
     OR EXISTS (SELECT 1 FROM unnest(p_sub_accounts) s WHERE NOT (s = ANY (t.sub_account_ids))) THEN
    RAISE EXCEPTION 'a job runs over distinct Sub-accounts the caller reaches' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_retry_of IS NOT NULL THEN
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

CREATE FUNCTION engine.job_item_finish(p_job uuid, p_sub uuid, p_status text, p_reason text, p_result jsonb) RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_status text;
BEGIN
  IF p_status NOT IN ('done', 'failed', 'skipped') THEN
    RAISE EXCEPTION 'a Sub-account''s step ends done, failed or skipped' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT j.status INTO v_status FROM engine.jobs j
   WHERE j.account_id = t.account_id AND j.id = p_job AND t.sub_account_id IS NULL
     AND j.principal_kind = t.principal_kind AND j.principal_id = t.principal_id AND j.on_behalf_of IS NOT DISTINCT FROM t.on_behalf_of
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'job % is not a job of this caller here', p_job USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF v_status <> 'running' THEN
    RAISE EXCEPTION 'job % is %', p_job, v_status USING ERRCODE = 'PJ001';
  END IF;
  UPDATE engine.job_items i SET status = p_status, reason = p_reason, result = coalesce(p_result, '{}'), finished_at = now()
   WHERE i.account_id = t.account_id AND i.job_id = p_job AND i.sub_account_id = p_sub AND i.status = 'pending';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Sub-account % has no step waiting in job %', p_sub, p_job USING ERRCODE = 'PJ001';
  END IF;
  UPDATE engine.jobs j SET updated_at = now() WHERE j.account_id = t.account_id AND j.id = p_job;
END
$$;

CREATE FUNCTION engine.job_control(p_job uuid, p_action text, OUT was text, OUT became text)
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
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no job % here', p_job USING ERRCODE = 'no_data_found';
  END IF;
  IF NOT ((j.principal_kind = t.principal_kind AND j.principal_id = t.principal_id AND j.on_behalf_of IS NOT DISTINCT FROM t.on_behalf_of)
          OR permissions.caller_may(j.perm_module, j.perm_action)) THEN
    RAISE EXCEPTION 'the caller may not control job %', p_job USING ERRCODE = 'insufficient_privilege';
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

REVOKE ALL ON FUNCTION engine.job_start(uuid, text, text, text, uuid, text, bigint, text, text, jsonb, uuid[], uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION engine.job_item_finish(uuid, uuid, text, text, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION engine.job_control(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION engine.job_start(uuid, text, text, text, uuid, text, bigint, text, text, jsonb, uuid[], uuid) TO mados_app;
GRANT EXECUTE ON FUNCTION engine.job_item_finish(uuid, uuid, text, text, jsonb) TO mados_app;
GRANT EXECUTE ON FUNCTION engine.job_control(uuid, text) TO mados_app;
