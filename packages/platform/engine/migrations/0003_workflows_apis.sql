-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

DO $$
DECLARE c record;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint
            WHERE conrelid = 'engine.pending'::regclass AND contype = 'f' AND confrelid = 'engine.workflow_version'::regclass LOOP
    EXECUTE format('ALTER TABLE engine.pending DROP CONSTRAINT %I', c.conname);
  END LOOP;
  FOR c IN SELECT conname FROM pg_constraint
            WHERE conrelid = 'engine.workflow_version'::regclass AND contype IN ('p', 'u') LOOP
    EXECUTE format('ALTER TABLE engine.workflow_version DROP CONSTRAINT %I', c.conname);
  END LOOP;
END
$$;
DROP INDEX engine.workflow_version_live;

ALTER TABLE engine.workflow_version
  ALTER COLUMN sub_account_id DROP NOT NULL,
  ALTER COLUMN trigger_event DROP NOT NULL,
  ADD COLUMN publisher_user_id uuid,
  ADD PRIMARY KEY (account_id, id),
  ADD UNIQUE (sub_account_id, account_id, id),
  ADD UNIQUE (account_id, workflow_id, version);
CREATE UNIQUE INDEX workflow_version_live ON engine.workflow_version (account_id, workflow_id) WHERE retired_at IS NULL;
CREATE INDEX workflow_version_account_trigger ON engine.workflow_version (account_id, trigger_event)
  WHERE retired_at IS NULL AND sub_account_id IS NULL;

ALTER TABLE engine.pending
  ADD FOREIGN KEY (account_id, workflow_version_id) REFERENCES engine.workflow_version (account_id, id),
  ALTER COLUMN event_id DROP NOT NULL,
  ADD COLUMN outputs jsonb,
  ADD COLUMN held_from smallint;

ALTER TABLE engine.pending DROP CONSTRAINT pending_state_check;
ALTER TABLE engine.history DROP CONSTRAINT history_kind_check, DROP CONSTRAINT history_outcome_check;
ALTER TABLE engine.pending ADD CONSTRAINT pending_state_check CHECK (state IN (0, 1, 2, 3));
ALTER TABLE engine.history
  ADD CONSTRAINT history_kind_check CHECK (kind IN (1, 2, 3, 4)),
  ADD CONSTRAINT history_outcome_check CHECK (outcome BETWEEN 1 AND 8);

CREATE TABLE engine.enrollment (
  day date NOT NULL,
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  workflow_id uuid NOT NULL,
  workflow_version_id uuid NOT NULL,
  record_id uuid,
  event_id uuid,
  started_by jsonb NOT NULL CHECK (jsonb_typeof(started_by) = 'object'),
  started_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, id, day)
) PARTITION BY RANGE (day);
CREATE INDEX enrollment_by_workflow ON engine.enrollment (sub_account_id, account_id, workflow_id, started_at DESC);
CREATE INDEX enrollment_by_record ON engine.enrollment (sub_account_id, account_id, record_id);
ALTER TABLE engine.enrollment ENABLE ROW LEVEL SECURITY;
ALTER TABLE engine.enrollment FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON engine.enrollment TO mados_migrator USING (true) WITH CHECK (true);

CREATE OR REPLACE FUNCTION engine.ensure_day_partitions(p_parent text, p_from date, p_to date) RETURNS integer
  LANGUAGE plpgsql
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
DECLARE
  d date := p_from;
  v_name text;
  v_made integer := 0;
BEGIN
  IF p_parent NOT IN ('history', 'enrollment_key', 'enrollment') THEN
    RAISE EXCEPTION 'engine.% is not partitioned by day', p_parent;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('engine.partitions'));
  WHILE d <= p_to LOOP
    v_name := p_parent || '_' || to_char(d, 'YYYYMMDD');
    IF to_regclass(format('engine.%I', v_name)) IS NULL THEN
      EXECUTE format('CREATE TABLE engine.%I PARTITION OF engine.%I FOR VALUES FROM (%L) TO (%L)', v_name, p_parent, d, d + 1);
      EXECUTE format('ALTER TABLE engine.%I ENABLE ROW LEVEL SECURITY', v_name);
      EXECUTE format('ALTER TABLE engine.%I FORCE ROW LEVEL SECURITY', v_name);
      EXECUTE format('CREATE POLICY migrator_all ON engine.%I TO mados_migrator USING (true) WITH CHECK (true)', v_name);
      v_made := v_made + 1;
    END IF;
    d := d + 1;
  END LOOP;
  RETURN v_made;
END
$$;

CREATE OR REPLACE FUNCTION engine.drop_day(p_parent text, p_day date) RETURNS text
  LANGUAGE plpgsql
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
DECLARE
  v_name text := p_parent || '_' || to_char(p_day, 'YYYYMMDD');
BEGIN
  IF p_parent NOT IN ('history', 'enrollment_key', 'enrollment') THEN
    RAISE EXCEPTION 'engine.% is not partitioned by day', p_parent;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('engine.partitions'));
  IF p_parent IN ('history', 'enrollment') AND EXISTS (
    SELECT 1 FROM engine.pending WHERE enrolled_at < ((p_day + 1)::timestamp AT TIME ZONE 'UTC')
  ) THEN
    RETURN 'kept';
  END IF;
  IF to_regclass(format('engine.%I', v_name)) IS NULL THEN
    RETURN 'absent';
  END IF;
  EXECUTE format('DROP TABLE engine.%I', v_name);
  RETURN 'dropped';
END
$$;

CREATE FUNCTION engine.advance(
  p_sub uuid, p_account uuid, p_enrollment uuid, p_fence bigint, p_version uuid,
  p_kind smallint, p_outcome smallint, p_detail jsonb,
  p_next_step smallint, p_next_state smallint, p_delay_s double precision, p_vt double precision,
  p_claimed_at timestamptz, p_save jsonb
) RETURNS boolean
  LANGUAGE plpgsql
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
DECLARE
  r engine.pending;
BEGIN
  SELECT * INTO r FROM engine.pending
   WHERE sub_account_id = p_sub AND account_id = p_account AND enrollment_id = p_enrollment
     AND fence = p_fence AND state = 1
   FOR UPDATE;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  IF p_version IS NOT NULL AND r.workflow_version_id <> p_version THEN
    RAISE EXCEPTION 'Enrollment % does not run this workflow version', p_enrollment USING ERRCODE = 'insufficient_privilege';
  END IF;
  INSERT INTO engine.history (day, sub_account_id, account_id, enrollment_id, seq, workflow_version_id, step, kind, outcome,
    attempts, due_at, claimed_at, finished_at, detail)
  VALUES ((now() AT TIME ZONE 'UTC')::date, r.sub_account_id, r.account_id, r.enrollment_id, r.seq, r.workflow_version_id,
    r.step, p_kind, p_outcome, r.attempts, r.run_at, coalesce(p_claimed_at, now()), now(), p_detail);
  IF p_next_step IS NULL THEN
    DELETE FROM engine.pending WHERE sub_account_id = p_sub AND account_id = p_account AND enrollment_id = p_enrollment;
  ELSE
    UPDATE engine.pending
       SET step = p_next_step, seq = r.seq + 1, state = p_next_state,
           run_at = CASE WHEN p_next_state = 0 THEN now() + make_interval(secs => coalesce(p_delay_s, 0)) ELSE now() END,
           vt = CASE WHEN p_next_state = 1 THEN p_vt END,
           fence = r.fence + 1, lease_until = '-infinity', lease_owner = NULL, attempts = 0,
           send_state = 0, send_started_at = NULL, last_error = NULL,
           outputs = CASE WHEN p_save IS NULL THEN r.outputs ELSE coalesce(r.outputs, '{}'::jsonb) || p_save END
     WHERE sub_account_id = p_sub AND account_id = p_account AND enrollment_id = p_enrollment;
  END IF;
  RETURN true;
END
$$;

CREATE OR REPLACE FUNCTION engine.advance(
  p_sub uuid, p_account uuid, p_enrollment uuid, p_fence bigint, p_version uuid,
  p_kind smallint, p_outcome smallint, p_detail jsonb,
  p_next_step smallint, p_next_state smallint, p_delay_s double precision, p_vt double precision,
  p_claimed_at timestamptz
) RETURNS boolean
  LANGUAGE sql
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
  SELECT engine.advance(p_sub, p_account, p_enrollment, p_fence, p_version, p_kind, p_outcome, p_detail,
    p_next_step, p_next_state, p_delay_s, p_vt, p_claimed_at, NULL::jsonb)
$$;

CREATE FUNCTION engine.step_enrollment_version(p_enrollment uuid) RETURNS uuid
  LANGUAGE plpgsql
  STABLE
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
DECLARE
  v_id uuid := engine.step_version();
  v_version uuid;
  v_workflow uuid;
BEGIN
  SELECT p.workflow_version_id, v.workflow_id INTO v_version, v_workflow
    FROM engine.pending p
    JOIN engine.workflow_version v ON v.account_id = p.account_id AND v.id = p.workflow_version_id
   WHERE p.sub_account_id = tenancy.sub_account_id() AND p.account_id = tenancy.account_id() AND p.enrollment_id = p_enrollment;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  IF v_id <> v_workflow AND v_id <> v_version THEN
    RAISE EXCEPTION 'Enrollment % is not of this workflow', p_enrollment USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN v_version;
END
$$;

CREATE OR REPLACE FUNCTION engine.step_version() RETURNS uuid
  LANGUAGE plpgsql
  STABLE
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
DECLARE
  v_kind text := tenancy.principal_kind();
  v_id text := split_part(coalesce(tenancy.principal_id(), ''), '/', 1);
BEGIN
  IF tenancy.account_id() IS NULL OR tenancy.sub_account_id() IS NULL THEN
    RAISE EXCEPTION 'a step runs inside its Sub-account''s tenant transaction' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF v_kind IS NULL OR v_kind NOT IN ('workflow', 'workflow-ai-step') THEN
    RAISE EXCEPTION 'only a workflow principal completes a step' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF v_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RAISE EXCEPTION 'a workflow principal is named by its workflow id' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN v_id::uuid;
END
$$;

CREATE FUNCTION engine.step_complete(
  p_enrollment uuid, p_fence bigint, p_kind smallint, p_outcome smallint, p_detail jsonb,
  p_next_step smallint, p_next_state smallint, p_delay_s double precision, p_vt double precision,
  p_claimed_at timestamptz, p_save jsonb
) RETURNS boolean
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
DECLARE
  v_version uuid := engine.step_enrollment_version(p_enrollment);
BEGIN
  IF v_version IS NULL THEN
    RETURN false;
  END IF;
  RETURN engine.advance(tenancy.sub_account_id(), tenancy.account_id(), p_enrollment, p_fence, v_version,
    p_kind, p_outcome, p_detail, p_next_step, p_next_state, p_delay_s, p_vt, p_claimed_at, p_save);
END
$$;

CREATE OR REPLACE FUNCTION engine.step_complete(
  p_enrollment uuid, p_fence bigint, p_kind smallint, p_outcome smallint, p_detail jsonb,
  p_next_step smallint, p_next_state smallint, p_delay_s double precision, p_vt double precision,
  p_claimed_at timestamptz
) RETURNS boolean
  LANGUAGE sql
  SECURITY DEFINER
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
  SELECT engine.step_complete(p_enrollment, p_fence, p_kind, p_outcome, p_detail, p_next_step, p_next_state, p_delay_s, p_vt,
    p_claimed_at, NULL::jsonb)
$$;

CREATE OR REPLACE FUNCTION engine.step_mark_sending(p_enrollment uuid, p_fence bigint) RETURNS boolean
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
DECLARE
  v_version uuid := engine.step_enrollment_version(p_enrollment);
BEGIN
  IF v_version IS NULL THEN
    RETURN false;
  END IF;
  RETURN engine.mark_sending(tenancy.sub_account_id(), tenancy.account_id(), p_enrollment, p_fence, v_version);
END
$$;

CREATE FUNCTION engine.publisher_reaches(p_account uuid, p_user uuid, p_sub uuid) RETURNS boolean
  LANGUAGE sql
  STABLE
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.users u
     WHERE u.account_id = p_account AND u.id = p_user AND u.deactivated_at IS NULL
       AND (u.reach = 'all' OR (u.reach = 'chosen' AND EXISTS (
         SELECT 1 FROM public.user_reach r WHERE r.sub_account_id = p_sub AND r.account_id = p_account AND r.user_id = p_user))))
$$;
REVOKE ALL ON FUNCTION engine.publisher_reaches(uuid, uuid, uuid) FROM PUBLIC;

CREATE FUNCTION engine.publish(
  p_sub uuid, p_account uuid, p_workflow uuid, p_id uuid, p_definition jsonb, p_trigger text, p_role jsonb, p_user uuid
) RETURNS integer
  LANGUAGE plpgsql
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
DECLARE
  v_last engine.workflow_version;
  v_version integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('engine.publish'), hashtext(p_workflow::text));
  SELECT * INTO v_last FROM engine.workflow_version
   WHERE account_id = p_account AND workflow_id = p_workflow ORDER BY version DESC LIMIT 1;
  IF FOUND AND v_last.sub_account_id IS DISTINCT FROM p_sub THEN
    RAISE EXCEPTION 'workflow % belongs to another place', p_workflow USING ERRCODE = 'insufficient_privilege';
  END IF;
  v_version := coalesce(v_last.version, 0) + 1;
  UPDATE engine.workflow_version SET retired_at = now()
   WHERE account_id = p_account AND workflow_id = p_workflow AND retired_at IS NULL;
  INSERT INTO engine.workflow_version (sub_account_id, account_id, id, workflow_id, version, definition, trigger_event,
                                       publisher_role, publisher_user_id)
  VALUES (p_sub, p_account, p_id, p_workflow, v_version, p_definition, p_trigger, p_role, p_user);
  RETURN v_version;
END
$$;

CREATE FUNCTION engine.publish_version(
  p_workflow uuid, p_id uuid, p_definition jsonb, p_trigger text, p_role jsonb, p_user uuid
) RETURNS integer
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
BEGIN
  IF tenancy.account_id() IS NULL THEN
    RAISE EXCEPTION 'publishing runs inside a tenant transaction' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN engine.publish(tenancy.sub_account_id(), tenancy.account_id(), p_workflow, p_id, p_definition, p_trigger, p_role, p_user);
END
$$;

CREATE FUNCTION engine.unpublish_workflow(p_workflow uuid) RETURNS boolean
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
BEGIN
  UPDATE engine.workflow_version SET retired_at = now()
   WHERE account_id = tenancy.account_id() AND workflow_id = p_workflow AND retired_at IS NULL
     AND sub_account_id IS NOT DISTINCT FROM tenancy.sub_account_id();
  RETURN FOUND;
END
$$;

CREATE FUNCTION engine.start_step(p_definition jsonb) RETURNS smallint
  LANGUAGE sql
  IMMUTABLE
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
  SELECT coalesce((SELECT (s.n - 1)::smallint FROM jsonb_array_elements(p_definition -> 'steps') WITH ORDINALITY AS s(step, n)
                    WHERE p_definition ->> 'start' IS NOT NULL AND s.step ->> 'id' = p_definition ->> 'start'), 0::smallint)
$$;

CREATE FUNCTION engine.enrol_record(p_workflow uuid, p_record uuid, p_enrollment uuid)
  RETURNS TABLE (enrollment_id uuid, workflow_version_id uuid, version integer)
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
DECLARE
  v_sub uuid := tenancy.sub_account_id();
  v_account uuid := tenancy.account_id();
  v engine.workflow_version;
  v_by jsonb;
BEGIN
  IF v_account IS NULL OR v_sub IS NULL THEN
    RAISE EXCEPTION 'an Enrollment runs in a Sub-account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT * INTO v FROM engine.workflow_version w
   WHERE w.account_id = v_account AND w.workflow_id = p_workflow AND w.retired_at IS NULL
     AND (w.sub_account_id = v_sub OR w.sub_account_id IS NULL);
  IF NOT FOUND THEN
    RETURN;
  END IF;
  v_by := jsonb_strip_nulls(jsonb_build_object('kind', tenancy.principal_kind(), 'id', tenancy.principal_id(),
    'onBehalfOf', nullif(tenancy.on_behalf_of(), '')));
  INSERT INTO engine.pending (sub_account_id, account_id, enrollment_id, workflow_version_id, event_id, record_id, step, state, run_at)
  VALUES (v_sub, v_account, p_enrollment, v.id, NULL, p_record, engine.start_step(v.definition), 0, now());
  INSERT INTO engine.enrollment (day, sub_account_id, account_id, id, workflow_id, workflow_version_id, record_id, event_id, started_by)
  VALUES ((now() AT TIME ZONE 'UTC')::date, v_sub, v_account, p_enrollment, p_workflow, v.id, p_record, NULL, v_by);
  RETURN QUERY SELECT p_enrollment, v.id, v.version;
END
$$;

CREATE FUNCTION engine.hold_enrollments(p_ids uuid[]) RETURNS SETOF uuid
  LANGUAGE sql
  SECURITY DEFINER
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
  UPDATE engine.pending
     SET held_from = state, state = 3, vt = NULL, fence = fence + 1, lease_until = '-infinity', lease_owner = NULL
   WHERE account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids())
     AND enrollment_id = ANY (p_ids) AND state <> 3
  RETURNING enrollment_id
$$;

CREATE FUNCTION engine.resume_enrollments(p_ids uuid[]) RETURNS SETOF uuid
  LANGUAGE sql
  SECURITY DEFINER
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
  UPDATE engine.pending
     SET state = CASE WHEN held_from = 2 THEN 2 ELSE 0 END, held_from = NULL, fence = fence + 1
   WHERE account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids())
     AND enrollment_id = ANY (p_ids) AND state = 3
  RETURNING enrollment_id
$$;

CREATE FUNCTION engine.retry_enrollments(p_ids uuid[]) RETURNS SETOF uuid
  LANGUAGE sql
  SECURITY DEFINER
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
  UPDATE engine.pending
     SET state = 0, run_at = now(), attempts = 0, last_error = NULL, fence = fence + 1
   WHERE account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids())
     AND enrollment_id = ANY (p_ids) AND state = 2
  RETURNING enrollment_id
$$;

CREATE FUNCTION engine.end_enrollments(p_ids uuid[], p_detail jsonb) RETURNS SETOF uuid
  LANGUAGE sql
  SECURITY DEFINER
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
  WITH gone AS (
    DELETE FROM engine.pending
     WHERE account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids())
       AND enrollment_id = ANY (p_ids)
    RETURNING *
  )
  INSERT INTO engine.history (day, sub_account_id, account_id, enrollment_id, seq, workflow_version_id, step, kind, outcome,
    attempts, due_at, claimed_at, finished_at, detail)
  SELECT (now() AT TIME ZONE 'UTC')::date, g.sub_account_id, g.account_id, g.enrollment_id, g.seq, g.workflow_version_id, g.step,
         4, 8, g.attempts, g.run_at, now(), now(), p_detail
    FROM gone g
  RETURNING enrollment_id
$$;

CREATE POLICY app_read ON engine.enrollment FOR SELECT TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
CREATE POLICY app_read ON engine.pending FOR SELECT TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
CREATE POLICY app_read ON engine.history FOR SELECT TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
CREATE POLICY app_read ON engine.workflow_version FOR SELECT TO mados_app
  USING (account_id = tenancy.account_id() AND (sub_account_id IS NULL OR sub_account_id = ANY (tenancy.sub_account_ids())));
GRANT SELECT ON engine.enrollment, engine.pending, engine.history, engine.workflow_version TO mados_app;

CREATE VIEW engine.enrollments WITH (security_invoker = true) AS
SELECT e.sub_account_id, e.account_id, e.id, e.workflow_id, e.workflow_version_id, v.version, e.record_id, e.event_id,
       e.started_by, e.started_at,
       CASE
         WHEN p.enrollment_id IS NULL THEN CASE WHEN last.kind = 4 THEN 'ended' ELSE 'finished' END
         WHEN p.state = 3 THEN 'held'
         WHEN p.state = 2 THEN 'stopped'
         WHEN p.state = 0 THEN 'waiting'
         WHEN p.lease_until > now() THEN 'running'
         ELSE 'ready'
       END AS status,
       CASE WHEN p.enrollment_id IS NULL THEN NULL ELSE coalesce(v.definition -> 'steps' -> p.step::integer ->> 'id', p.step::text) END AS step_id,
       p.run_at, p.last_error, p.attempts,
       CASE WHEN p.enrollment_id IS NULL THEN last.finished_at END AS ended_at,
       coalesce(h.steps, '[]'::jsonb) AS steps
  FROM engine.enrollment e
  JOIN engine.workflow_version v ON v.account_id = e.account_id AND v.id = e.workflow_version_id
  LEFT JOIN engine.pending p ON p.sub_account_id = e.sub_account_id AND p.account_id = e.account_id AND p.enrollment_id = e.id
  LEFT JOIN LATERAL (
    SELECT jsonb_agg(jsonb_build_object(
             'seq', x.seq,
             'stepId', coalesce(v.definition -> 'steps' -> x.step::integer ->> 'id', x.step::text),
             'kind', x.kind, 'outcome', x.outcome, 'at', x.finished_at, 'detail', x.detail) ORDER BY x.seq, x.kind) AS steps
      FROM engine.history x
     WHERE x.sub_account_id = e.sub_account_id AND x.account_id = e.account_id AND x.enrollment_id = e.id
  ) h ON true
  LEFT JOIN LATERAL (
    SELECT x.kind, x.finished_at FROM engine.history x
     WHERE x.sub_account_id = e.sub_account_id AND x.account_id = e.account_id AND x.enrollment_id = e.id
     ORDER BY x.seq DESC, x.kind DESC LIMIT 1
  ) last ON true;
GRANT SELECT ON engine.enrollments TO mados_app;

REVOKE ALL ON FUNCTION engine.advance(uuid, uuid, uuid, bigint, uuid, smallint, smallint, jsonb, smallint, smallint, double precision, double precision, timestamptz, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION engine.step_enrollment_version(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION engine.step_complete(uuid, bigint, smallint, smallint, jsonb, smallint, smallint, double precision, double precision, timestamptz, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION engine.publish(uuid, uuid, uuid, uuid, jsonb, text, jsonb, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION engine.publish_version(uuid, uuid, jsonb, text, jsonb, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION engine.unpublish_workflow(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION engine.start_step(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION engine.enrol_record(uuid, uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION engine.hold_enrollments(uuid[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION engine.resume_enrollments(uuid[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION engine.retry_enrollments(uuid[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION engine.end_enrollments(uuid[], jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION engine.step_complete(uuid, bigint, smallint, smallint, jsonb, smallint, smallint, double precision, double precision, timestamptz, jsonb) TO mados_app;
GRANT EXECUTE ON FUNCTION engine.publish_version(uuid, uuid, jsonb, text, jsonb, uuid) TO mados_app;
GRANT EXECUTE ON FUNCTION engine.unpublish_workflow(uuid) TO mados_app;
GRANT EXECUTE ON FUNCTION engine.enrol_record(uuid, uuid, uuid) TO mados_app;
GRANT EXECUTE ON FUNCTION engine.hold_enrollments(uuid[]) TO mados_app;
GRANT EXECUTE ON FUNCTION engine.resume_enrollments(uuid[]) TO mados_app;
GRANT EXECUTE ON FUNCTION engine.retry_enrollments(uuid[]) TO mados_app;
GRANT EXECUTE ON FUNCTION engine.end_enrollments(uuid[], jsonb) TO mados_app;
