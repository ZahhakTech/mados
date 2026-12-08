-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE engine.workflow_version ADD COLUMN trigger_events text[];
CREATE INDEX workflow_version_listens ON engine.workflow_version (account_id, sub_account_id)
  WHERE retired_at IS NULL AND trigger_events IS NOT NULL;

CREATE FUNCTION engine.set_trigger_events(p_workflow uuid, p_events text[]) RETURNS boolean
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
BEGIN
  UPDATE engine.workflow_version SET trigger_events = CASE WHEN cardinality(p_events) = 0 THEN NULL ELSE p_events END
   WHERE account_id = tenancy.account_id() AND workflow_id = p_workflow AND retired_at IS NULL
     AND sub_account_id IS NOT DISTINCT FROM tenancy.sub_account_id();
  RETURN FOUND;
END
$$;

CREATE FUNCTION engine.enrol_event(
  p_workflow uuid, p_record uuid, p_enrollment uuid, p_event uuid, p_day date, p_start text, p_outputs jsonb
) RETURNS TABLE (enrollment_id uuid, workflow_version_id uuid, version integer)
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
DECLARE
  v_sub uuid := tenancy.sub_account_id();
  v_account uuid := tenancy.account_id();
  v engine.workflow_version;
  v_by jsonb;
  v_step smallint;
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
  IF p_event IS NOT NULL THEN
    INSERT INTO engine.enrollment_key (day, sub_account_id, account_id, event_id, workflow_id, enrollment_id)
    VALUES (p_day, v_sub, v_account, p_event, p_workflow, p_enrollment)
    ON CONFLICT DO NOTHING;
    IF NOT FOUND THEN
      RETURN;
    END IF;
  END IF;
  v_step := coalesce((SELECT (s.n - 1)::smallint FROM jsonb_array_elements(v.definition -> 'steps') WITH ORDINALITY AS s(step, n)
                       WHERE p_start IS NOT NULL AND s.step ->> 'id' = p_start), engine.start_step(v.definition));
  v_by := jsonb_strip_nulls(jsonb_build_object('kind', tenancy.principal_kind(), 'id', tenancy.principal_id(),
    'onBehalfOf', nullif(tenancy.on_behalf_of(), '')));
  INSERT INTO engine.pending (sub_account_id, account_id, enrollment_id, workflow_version_id, event_id, record_id, step, state, run_at, outputs)
  VALUES (v_sub, v_account, p_enrollment, v.id, p_event, p_record, v_step, 0, now(), p_outputs);
  INSERT INTO engine.enrollment (day, sub_account_id, account_id, id, workflow_id, workflow_version_id, record_id, event_id, started_by)
  VALUES ((now() AT TIME ZONE 'UTC')::date, v_sub, v_account, p_enrollment, p_workflow, v.id, p_record, p_event,
          CASE WHEN p_event IS NULL THEN v_by ELSE v_by || jsonb_build_object('eventId', p_event) END);
  RETURN QUERY SELECT p_enrollment, v.id, v.version;
END
$$;

CREATE TABLE engine.scheduled_event (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  key text NOT NULL CHECK (key <> ''),
  type text NOT NULL CHECK (type <> ''),
  record_kind text,
  record_id uuid,
  data jsonb NOT NULL DEFAULT '{}',
  run_at timestamptz NOT NULL,
  event_id uuid,
  attempts integer NOT NULL DEFAULT 0,
  PRIMARY KEY (sub_account_id, account_id, key)
);
CREATE INDEX scheduled_event_due ON engine.scheduled_event (run_at);
ALTER TABLE engine.scheduled_event ENABLE ROW LEVEL SECURITY;
ALTER TABLE engine.scheduled_event FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON engine.scheduled_event TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_read ON engine.scheduled_event FOR SELECT TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT ON engine.scheduled_event TO mados_app;

CREATE FUNCTION engine.schedule_event(p_key text, p_type text, p_record_kind text, p_record uuid, p_data jsonb, p_at timestamptz)
  RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
BEGIN
  IF tenancy.account_id() IS NULL OR tenancy.sub_account_id() IS NULL THEN
    RAISE EXCEPTION 'a due event belongs to a Sub-account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  INSERT INTO engine.scheduled_event (sub_account_id, account_id, key, type, record_kind, record_id, data, run_at)
  VALUES (tenancy.sub_account_id(), tenancy.account_id(), p_key, p_type, p_record_kind, p_record, coalesce(p_data, '{}'), p_at)
  ON CONFLICT (sub_account_id, account_id, key) DO UPDATE
    SET type = excluded.type, record_kind = excluded.record_kind, record_id = excluded.record_id, data = excluded.data,
        run_at = excluded.run_at, event_id = NULL, attempts = 0;
END
$$;

CREATE FUNCTION engine.cancel_events(p_key text) RETURNS integer
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
DECLARE n integer;
BEGIN
  DELETE FROM engine.scheduled_event
   WHERE account_id = tenancy.account_id() AND sub_account_id = tenancy.sub_account_id()
     AND (key = p_key OR (right(p_key, 1) = '%' AND starts_with(key, left(p_key, -1))));
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END
$$;

REVOKE ALL ON FUNCTION engine.set_trigger_events(uuid, text[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION engine.enrol_event(uuid, uuid, uuid, uuid, date, text, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION engine.schedule_event(text, text, text, uuid, jsonb, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION engine.cancel_events(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION engine.set_trigger_events(uuid, text[]) TO mados_app;
GRANT EXECUTE ON FUNCTION engine.enrol_event(uuid, uuid, uuid, uuid, date, text, jsonb) TO mados_app;
GRANT EXECUTE ON FUNCTION engine.schedule_event(text, text, text, uuid, jsonb, timestamptz) TO mados_app;
GRANT EXECUTE ON FUNCTION engine.cancel_events(text) TO mados_app;
