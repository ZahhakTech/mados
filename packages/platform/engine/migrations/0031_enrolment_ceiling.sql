-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE INDEX enrollment_by_record_workflow ON engine.enrollment (sub_account_id, account_id, record_id, workflow_id, started_at);

CREATE OR REPLACE FUNCTION engine.enrol_event(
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
  v_recent integer;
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
  IF p_event IS NOT NULL AND p_record IS NOT NULL THEN
    SELECT count(*) INTO v_recent FROM (
      SELECT 1 FROM engine.enrollment e
       WHERE e.sub_account_id = v_sub AND e.account_id = v_account AND e.record_id = p_record AND e.workflow_id = p_workflow
         AND e.started_at > now() - interval '10 minutes'
         AND e.day >= ((now() - interval '10 minutes') AT TIME ZONE 'UTC')::date
       LIMIT 50) recent;
    IF v_recent >= 50 THEN
      RAISE WARNING 'enrol_ceiling: workflow % enrolled a Record 50 times in 10 minutes in Sub-account %; the next enrols nothing', p_workflow, v_sub;
      RETURN;
    END IF;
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
