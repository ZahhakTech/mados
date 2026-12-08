-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION engine.caller_plans(p_tool text) RETURNS boolean
  LANGUAGE plpgsql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_planners text[];
  v_kinds text[];
BEGIN
  SELECT d.planned_by, d.planned_by_kinds INTO v_planners, v_kinds FROM engine.due_tools d WHERE d.tool = p_tool;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  RETURN t.principal_kind = 'system'
    OR t.principal_kind = ANY (v_kinds)
    OR EXISTS (SELECT 1 FROM unnest(v_planners) p WHERE permissions.caller_may_tool(p));
END
$$;
REVOKE ALL ON FUNCTION engine.caller_plans(text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION engine.schedule_event(p_key text, p_type text, p_record_kind text, p_record uuid, p_data jsonb, p_at timestamptz, p_tool text)
  RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
BEGIN
  IF t.account_id IS NULL OR (t.sub_account_id IS NULL AND p_tool IS NULL) THEN
    RAISE EXCEPTION 'a due event for workflows belongs to a Sub-account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF EXISTS (SELECT 1 FROM engine.platform_tools pt WHERE pt.tool = p_tool OR pt.key = p_key) THEN
    RETURN;
  END IF;
  IF p_tool IS NOT NULL AND t.principal_kind IS DISTINCT FROM 'system' THEN
    IF NOT EXISTS (SELECT 1 FROM engine.due_tools d WHERE d.tool = p_tool) THEN
      RAISE EXCEPTION 'only the platform hands a due event to %', p_tool USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NOT engine.caller_plans(p_tool) THEN
      RAISE EXCEPTION 'only a caller who may plan it hands a due event to %', p_tool USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;
  INSERT INTO engine.scheduled_event (sub_account_id, account_id, key, type, record_kind, record_id, data, run_at, tool)
  VALUES (t.sub_account_id, t.account_id, p_key, p_type, p_record_kind, p_record, coalesce(p_data, '{}'), p_at, p_tool)
  ON CONFLICT (sub_account_id, account_id, key) DO UPDATE
    SET type = excluded.type, record_kind = excluded.record_kind, record_id = excluded.record_id, data = excluded.data,
        run_at = excluded.run_at, tool = excluded.tool, event_id = NULL, attempts = 0;
END
$$;

CREATE OR REPLACE FUNCTION engine.set_trigger_listener(p_key text, p_tool text, p_types text[], p_triggers jsonb, p_data jsonb)
  RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
BEGIN
  IF t.account_id IS NULL OR t.sub_account_id IS NULL THEN
    RAISE EXCEPTION 'a trigger listener belongs to a Sub-account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM engine.due_tools d WHERE d.tool = p_tool) THEN
    RAISE EXCEPTION 'only the modules'' timed work listens to triggers, not %', p_tool USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT engine.caller_plans(p_tool) THEN
    RAISE EXCEPTION 'only a caller who may plan % sets a listener for it', p_tool USING ERRCODE = 'insufficient_privilege';
  END IF;
  INSERT INTO engine.trigger_listener (sub_account_id, account_id, key, tool, types, triggers, data)
  VALUES (t.sub_account_id, t.account_id, p_key, p_tool, p_types, coalesce(p_triggers, '[]'), coalesce(p_data, '{}'))
  ON CONFLICT (sub_account_id, account_id, key) DO UPDATE
    SET tool = excluded.tool, types = excluded.types, triggers = excluded.triggers, data = excluded.data;
END
$$;

CREATE OR REPLACE FUNCTION engine.drop_trigger_listeners(p_key text) RETURNS integer
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  n integer;
BEGIN
  DELETE FROM engine.trigger_listener l
   WHERE l.account_id = t.account_id AND l.sub_account_id = t.sub_account_id
     AND (l.key = p_key OR (right(p_key, 1) = '%' AND starts_with(l.key, left(p_key, -1))))
     AND engine.caller_plans(l.tool);
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END
$$;
