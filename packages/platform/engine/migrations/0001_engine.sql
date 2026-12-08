-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE SCHEMA engine;
GRANT USAGE ON SCHEMA engine TO mados_app;

CREATE TABLE engine.workflow_version (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  workflow_id uuid NOT NULL,
  version integer NOT NULL CHECK (version >= 1),
  definition jsonb NOT NULL,
  trigger_event text NOT NULL CHECK (btrim(trigger_event) <> ''),
  publisher_role jsonb NOT NULL,
  published_at timestamptz NOT NULL DEFAULT now(),
  retired_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, id),
  UNIQUE (sub_account_id, account_id, workflow_id, version),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES public.sub_accounts (id, account_id)
);
CREATE UNIQUE INDEX workflow_version_live ON engine.workflow_version (sub_account_id, account_id, workflow_id)
  WHERE retired_at IS NULL;
CREATE INDEX workflow_version_trigger ON engine.workflow_version (sub_account_id, trigger_event)
  WHERE retired_at IS NULL;

CREATE TABLE engine.fair_clock (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  weight real NOT NULL DEFAULT 1 CHECK (weight > 0),
  vfinish double precision NOT NULL DEFAULT 0,
  PRIMARY KEY (sub_account_id, account_id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES public.sub_accounts (id, account_id)
) WITH (fillfactor = 50);

CREATE TABLE engine.virtual_time (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  v double precision NOT NULL
);
INSERT INTO engine.virtual_time (id, v) VALUES (true, 0);

CREATE TABLE engine.pending (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  enrollment_id uuid NOT NULL,
  workflow_version_id uuid NOT NULL,
  event_id uuid NOT NULL,
  record_id uuid,
  step smallint NOT NULL CHECK (step >= 0),
  seq integer NOT NULL DEFAULT 0,
  state smallint NOT NULL CHECK (state IN (0, 1, 2)),
  run_at timestamptz NOT NULL,
  vt double precision,
  fence bigint NOT NULL DEFAULT 0,
  lease_until timestamptz NOT NULL DEFAULT '-infinity',
  lease_owner text,
  attempts smallint NOT NULL DEFAULT 0,
  send_state smallint NOT NULL DEFAULT 0 CHECK (send_state IN (0, 1)),
  send_started_at timestamptz,
  last_error jsonb,
  enrolled_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, enrollment_id),
  FOREIGN KEY (sub_account_id, account_id, workflow_version_id)
    REFERENCES engine.workflow_version (sub_account_id, account_id, id),
  CHECK (state <> 1 OR vt IS NOT NULL)
) WITH (fillfactor = 70,
        autovacuum_vacuum_scale_factor = 0, autovacuum_vacuum_threshold = 20000,
        autovacuum_vacuum_insert_scale_factor = 0, autovacuum_vacuum_insert_threshold = 50000,
        autovacuum_vacuum_cost_delay = 0);
CREATE INDEX pending_ready ON engine.pending (vt) WHERE state = 1;
CREATE INDEX pending_timer ON engine.pending (run_at) WHERE state = 0;
CREATE INDEX pending_by_enrolled ON engine.pending (enrolled_at);

CREATE TABLE engine.enrollment_key (
  day date NOT NULL,
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  event_id uuid NOT NULL,
  workflow_id uuid NOT NULL,
  enrollment_id uuid NOT NULL,
  PRIMARY KEY (sub_account_id, account_id, event_id, workflow_id, day)
) PARTITION BY RANGE (day);

CREATE TABLE engine.history (
  day date NOT NULL,
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  enrollment_id uuid NOT NULL,
  seq integer NOT NULL,
  workflow_version_id uuid NOT NULL,
  step smallint NOT NULL,
  kind smallint NOT NULL CHECK (kind IN (1, 2, 3)),
  outcome smallint NOT NULL CHECK (outcome BETWEEN 1 AND 6),
  attempts smallint NOT NULL,
  due_at timestamptz NOT NULL,
  claimed_at timestamptz NOT NULL,
  finished_at timestamptz NOT NULL,
  detail jsonb,
  PRIMARY KEY (sub_account_id, account_id, enrollment_id, seq, day)
) PARTITION BY RANGE (day);

CREATE TABLE engine.unknown_outcome (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  enrollment_id uuid NOT NULL,
  step smallint NOT NULL,
  ref text NOT NULL,
  purpose text NOT NULL,
  send_started_at timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  resolution text,
  PRIMARY KEY (sub_account_id, account_id, enrollment_id, step),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES public.sub_accounts (id, account_id)
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['workflow_version', 'fair_clock', 'virtual_time', 'pending', 'enrollment_key', 'history', 'unknown_outcome'] LOOP
    EXECUTE format('ALTER TABLE engine.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE engine.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY migrator_all ON engine.%I TO mados_migrator USING (true) WITH CHECK (true)', t);
  END LOOP;
END
$$;

CREATE FUNCTION engine.ensure_day_partitions(p_parent text, p_from date, p_to date) RETURNS integer
  LANGUAGE plpgsql
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
DECLARE
  d date := p_from;
  v_name text;
  v_made integer := 0;
BEGIN
  IF p_parent NOT IN ('history', 'enrollment_key') THEN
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

CREATE FUNCTION engine.drop_day(p_parent text, p_day date) RETURNS text
  LANGUAGE plpgsql
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
DECLARE
  v_name text := p_parent || '_' || to_char(p_day, 'YYYYMMDD');
BEGIN
  IF p_parent NOT IN ('history', 'enrollment_key') THEN
    RAISE EXCEPTION 'engine.% is not partitioned by day', p_parent;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('engine.partitions'));
  IF p_parent = 'history' AND EXISTS (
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

CREATE FUNCTION engine.advance_clocks(p_subs uuid[], p_accounts uuid[], p_counts integer[], p_v double precision)
  RETURNS TABLE (sub_account_id uuid, start double precision, step double precision)
  LANGUAGE plpgsql
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
BEGIN
  INSERT INTO engine.fair_clock (sub_account_id, account_id)
  SELECT DISTINCT u.sub, u.account FROM unnest(p_subs, p_accounts) AS u(sub, account)
  ON CONFLICT DO NOTHING;
  RETURN QUERY
  WITH want AS MATERIALIZED (
    SELECT u.sub, u.account, sum(u.n)::integer AS n
    FROM unnest(p_subs, p_accounts, p_counts) AS u(sub, account, n)
    GROUP BY u.sub, u.account
  ),
  locked AS MATERIALIZED (
    SELECT c.sub_account_id, c.account_id
    FROM engine.fair_clock c JOIN want w ON w.sub = c.sub_account_id AND w.account = c.account_id
    ORDER BY c.sub_account_id
    FOR UPDATE OF c
  ),
  base AS MATERIALIZED (
    SELECT greatest(coalesce(p_v, 0), (SELECT t.v FROM engine.virtual_time t WHERE t.id)) AS v
  )
  UPDATE engine.fair_clock c
     SET vfinish = greatest(c.vfinish, base.v) + w.n / c.weight
    FROM locked k, want w, base
   WHERE c.sub_account_id = k.sub_account_id AND c.account_id = k.account_id
     AND w.sub = k.sub_account_id AND w.account = k.account_id
  RETURNING c.sub_account_id, c.vfinish - w.n / c.weight, (1 / c.weight)::double precision;
END
$$;

CREATE FUNCTION engine.sync_virtual_time(p_v double precision) RETURNS double precision
  LANGUAGE sql
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
  UPDATE engine.virtual_time SET v = greatest(v, p_v) WHERE id RETURNING v
$$;

CREATE FUNCTION engine.advance(
  p_sub uuid, p_account uuid, p_enrollment uuid, p_fence bigint, p_version uuid,
  p_kind smallint, p_outcome smallint, p_detail jsonb,
  p_next_step smallint, p_next_state smallint, p_delay_s double precision, p_vt double precision,
  p_claimed_at timestamptz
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
           send_state = 0, send_started_at = NULL, last_error = NULL
     WHERE sub_account_id = p_sub AND account_id = p_account AND enrollment_id = p_enrollment;
  END IF;
  RETURN true;
END
$$;

CREATE FUNCTION engine.mark_sending(p_sub uuid, p_account uuid, p_enrollment uuid, p_fence bigint, p_version uuid)
  RETURNS boolean
  LANGUAGE plpgsql
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
BEGIN
  UPDATE engine.pending SET send_state = 1, send_started_at = now()
   WHERE sub_account_id = p_sub AND account_id = p_account AND enrollment_id = p_enrollment
     AND fence = p_fence AND state = 1 AND (p_version IS NULL OR workflow_version_id = p_version);
  RETURN FOUND;
END
$$;

CREATE FUNCTION engine.defer(
  p_sub uuid, p_account uuid, p_enrollment uuid, p_fence bigint,
  p_delay_s double precision, p_unmark boolean, p_stop boolean, p_error jsonb
) RETURNS boolean
  LANGUAGE plpgsql
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
BEGIN
  UPDATE engine.pending
     SET state = CASE WHEN p_stop THEN 2 ELSE 0 END,
         run_at = now() + make_interval(secs => greatest(coalesce(p_delay_s, 0), 0)), vt = NULL,
         fence = fence + 1, lease_until = '-infinity', lease_owner = NULL,
         send_state = CASE WHEN p_unmark THEN 0 ELSE send_state END,
         send_started_at = CASE WHEN p_unmark THEN NULL ELSE send_started_at END,
         last_error = coalesce(p_error, last_error)
   WHERE sub_account_id = p_sub AND account_id = p_account AND enrollment_id = p_enrollment
     AND fence = p_fence AND state = 1;
  RETURN FOUND;
END
$$;

CREATE FUNCTION engine.step_version() RETURNS uuid
  LANGUAGE plpgsql
  STABLE
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
DECLARE
  v_kind text := current_setting('tenancy.principal_kind', true);
  v_id text := split_part(coalesce(current_setting('tenancy.principal_id', true), ''), '/', 1);
BEGIN
  IF tenancy.account_id() IS NULL OR tenancy.sub_account_id() IS NULL THEN
    RAISE EXCEPTION 'a step runs inside its Sub-account''s tenant transaction' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF v_kind IS NULL OR v_kind NOT IN ('workflow', 'workflow-ai-step') THEN
    RAISE EXCEPTION 'only a workflow principal completes a step' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF v_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RAISE EXCEPTION 'a workflow principal is named by its version id' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN v_id::uuid;
END
$$;

CREATE FUNCTION engine.step_complete(
  p_enrollment uuid, p_fence bigint, p_kind smallint, p_outcome smallint, p_detail jsonb,
  p_next_step smallint, p_next_state smallint, p_delay_s double precision, p_vt double precision,
  p_claimed_at timestamptz
) RETURNS boolean
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
BEGIN
  RETURN engine.advance(tenancy.sub_account_id(), tenancy.account_id(), p_enrollment, p_fence, engine.step_version(),
    p_kind, p_outcome, p_detail, p_next_step, p_next_state, p_delay_s, p_vt, p_claimed_at);
END
$$;

CREATE FUNCTION engine.step_mark_sending(p_enrollment uuid, p_fence bigint) RETURNS boolean
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
BEGIN
  RETURN engine.mark_sending(tenancy.sub_account_id(), tenancy.account_id(), p_enrollment, p_fence, engine.step_version());
END
$$;

REVOKE ALL ON FUNCTION engine.ensure_day_partitions(text, date, date) FROM PUBLIC;
REVOKE ALL ON FUNCTION engine.drop_day(text, date) FROM PUBLIC;
REVOKE ALL ON FUNCTION engine.advance_clocks(uuid[], uuid[], integer[], double precision) FROM PUBLIC;
REVOKE ALL ON FUNCTION engine.sync_virtual_time(double precision) FROM PUBLIC;
REVOKE ALL ON FUNCTION engine.advance(uuid, uuid, uuid, bigint, uuid, smallint, smallint, jsonb, smallint, smallint, double precision, double precision, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION engine.mark_sending(uuid, uuid, uuid, bigint, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION engine.defer(uuid, uuid, uuid, bigint, double precision, boolean, boolean, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION engine.step_version() FROM PUBLIC;
REVOKE ALL ON FUNCTION engine.step_complete(uuid, bigint, smallint, smallint, jsonb, smallint, smallint, double precision, double precision, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION engine.step_mark_sending(uuid, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION engine.step_complete(uuid, bigint, smallint, smallint, jsonb, smallint, smallint, double precision, double precision, timestamptz) TO mados_app;
GRANT EXECUTE ON FUNCTION engine.step_mark_sending(uuid, bigint) TO mados_app;
