-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION engine.step_tenant(OUT sub uuid, OUT account uuid, OUT principal uuid)
  LANGUAGE plpgsql
  STABLE
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_id text := split_part(coalesce(t.principal_id, ''), '/', 1);
BEGIN
  IF t.account_id IS NULL OR t.sub_account_id IS NULL THEN
    RAISE EXCEPTION 'a step runs inside its Sub-account''s tenant transaction' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF t.principal_kind IS NULL OR t.principal_kind NOT IN ('workflow', 'workflow-ai-step') THEN
    RAISE EXCEPTION 'only a workflow principal completes a step' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF v_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RAISE EXCEPTION 'a workflow principal is named by its workflow id' USING ERRCODE = 'insufficient_privilege';
  END IF;
  sub := t.sub_account_id;
  account := t.account_id;
  principal := v_id::uuid;
END
$$;

CREATE FUNCTION engine.step_enrollment(p_enrollment uuid, OUT sub uuid, OUT account uuid, OUT version uuid)
  LANGUAGE plpgsql
  STABLE
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
DECLARE
  v_principal uuid;
  v_workflow uuid;
BEGIN
  SELECT s.sub, s.account, s.principal INTO sub, account, v_principal FROM engine.step_tenant() s;
  SELECT p.workflow_version_id, v.workflow_id INTO version, v_workflow
    FROM engine.pending p
    JOIN engine.workflow_version v ON v.account_id = p.account_id AND v.id = p.workflow_version_id
   WHERE p.sub_account_id = sub AND p.account_id = account AND p.enrollment_id = p_enrollment;
  IF NOT FOUND THEN
    version := NULL;
    RETURN;
  END IF;
  IF v_principal <> v_workflow AND v_principal <> version THEN
    RAISE EXCEPTION 'Enrollment % is not of this workflow', p_enrollment USING ERRCODE = 'insufficient_privilege';
  END IF;
END
$$;

CREATE OR REPLACE FUNCTION engine.step_version() RETURNS uuid
  LANGUAGE sql
  STABLE
  SET search_path = engine, pg_catalog, pg_temp
  AS $$ SELECT principal FROM engine.step_tenant() $$;

CREATE OR REPLACE FUNCTION engine.step_enrollment_version(p_enrollment uuid) RETURNS uuid
  LANGUAGE sql
  STABLE
  SET search_path = engine, pg_catalog, pg_temp
  AS $$ SELECT version FROM engine.step_enrollment(p_enrollment) $$;

CREATE OR REPLACE FUNCTION engine.step_complete(
  p_enrollment uuid, p_fence bigint, p_kind smallint, p_outcome smallint, p_detail jsonb,
  p_next_step smallint, p_next_state smallint, p_delay_s double precision, p_vt double precision,
  p_claimed_at timestamptz, p_save jsonb
) RETURNS boolean
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
DECLARE
  s record;
BEGIN
  SELECT * INTO s FROM engine.step_enrollment(p_enrollment);
  IF s.version IS NULL THEN
    RETURN false;
  END IF;
  RETURN engine.advance(s.sub, s.account, p_enrollment, p_fence, s.version,
    p_kind, p_outcome, p_detail, p_next_step, p_next_state, p_delay_s, p_vt, p_claimed_at, p_save);
END
$$;

CREATE OR REPLACE FUNCTION engine.step_mark_sending(p_enrollment uuid, p_fence bigint) RETURNS boolean
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
DECLARE
  s record;
BEGIN
  SELECT * INTO s FROM engine.step_enrollment(p_enrollment);
  IF s.version IS NULL THEN
    RETURN false;
  END IF;
  RETURN engine.mark_sending(s.sub, s.account, p_enrollment, p_fence, s.version);
END
$$;

REVOKE ALL ON FUNCTION engine.step_tenant() FROM PUBLIC;
REVOKE ALL ON FUNCTION engine.step_enrollment(uuid) FROM PUBLIC;

DROP INDEX engine.pending_by_enrolled;

CREATE FUNCTION engine.oldest_pending_start() RETURNS timestamptz
  LANGUAGE sql
  STABLE
  SET search_path = engine, pg_catalog, pg_temp
  AS $$ SELECT min(enrolled_at) FROM engine.pending $$;
REVOKE ALL ON FUNCTION engine.oldest_pending_start() FROM PUBLIC;

CREATE FUNCTION engine.drop_day(p_parent text, p_day date, p_oldest timestamptz) RETURNS text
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
  IF p_parent IN ('history', 'enrollment') AND p_oldest IS NOT NULL
     AND p_oldest < ((p_day + 1)::timestamp AT TIME ZONE 'UTC') THEN
    RETURN 'kept';
  END IF;
  IF to_regclass(format('engine.%I', v_name)) IS NULL THEN
    RETURN 'absent';
  END IF;
  EXECUTE format('DROP TABLE engine.%I', v_name);
  RETURN 'dropped';
END
$$;
REVOKE ALL ON FUNCTION engine.drop_day(text, date, timestamptz) FROM PUBLIC;

CREATE OR REPLACE FUNCTION engine.drop_day(p_parent text, p_day date) RETURNS text
  LANGUAGE sql
  SET search_path = engine, pg_catalog, pg_temp
  AS $$ SELECT engine.drop_day(p_parent, p_day, engine.oldest_pending_start()) $$;

CREATE FUNCTION engine.settle_all(
  p_sub uuid[], p_account uuid[], p_enrollment uuid[], p_fence bigint[], p_advance boolean[],
  p_kind smallint[], p_outcome smallint[], p_detail jsonb[], p_next_step smallint[], p_next_state smallint[],
  p_delay_s double precision[], p_vt double precision[], p_claimed_at timestamptz[], p_save jsonb[],
  p_unknown_ref text[], p_unknown_purpose text[], p_step smallint[], p_send_started_at timestamptz[],
  p_unmark boolean[], p_stop boolean[], p_error jsonb[]
) RETURNS boolean[]
  LANGUAGE plpgsql
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
DECLARE
  v_ok boolean[] := '{}';
  v boolean;
BEGIN
  FOR i IN 1 .. coalesce(array_length(p_enrollment, 1), 0) LOOP
    IF p_advance[i] THEN
      v := engine.advance(p_sub[i], p_account[i], p_enrollment[i], p_fence[i], NULL, p_kind[i], p_outcome[i], p_detail[i],
        p_next_step[i], p_next_state[i], p_delay_s[i], p_vt[i], p_claimed_at[i], p_save[i]);
      IF v AND p_unknown_ref[i] IS NOT NULL THEN
        INSERT INTO engine.unknown_outcome (sub_account_id, account_id, enrollment_id, step, ref, purpose, send_started_at)
        VALUES (p_sub[i], p_account[i], p_enrollment[i], p_step[i], p_unknown_ref[i], p_unknown_purpose[i], coalesce(p_send_started_at[i], now()))
        ON CONFLICT DO NOTHING;
      END IF;
    ELSE
      v := engine.defer(p_sub[i], p_account[i], p_enrollment[i], p_fence[i], p_delay_s[i], p_unmark[i], p_stop[i], p_error[i]);
    END IF;
    v_ok := v_ok || v;
  END LOOP;
  RETURN v_ok;
END
$$;
REVOKE ALL ON FUNCTION engine.settle_all(uuid[], uuid[], uuid[], bigint[], boolean[], smallint[], smallint[], jsonb[], smallint[], smallint[],
  double precision[], double precision[], timestamptz[], jsonb[], text[], text[], smallint[], timestamptz[], boolean[], boolean[], jsonb[]) FROM PUBLIC;
