-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE engine.due_tools DROP CONSTRAINT due_tools_planned_by_check;
ALTER TABLE engine.due_tools ALTER COLUMN planned_by TYPE text[] USING (CASE WHEN planned_by IS NULL THEN '{}'::text[] ELSE ARRAY[planned_by] END);
ALTER TABLE engine.due_tools ALTER COLUMN planned_by SET DEFAULT '{}';
ALTER TABLE engine.due_tools ALTER COLUMN planned_by SET NOT NULL;
ALTER TABLE engine.due_tools ADD CONSTRAINT due_tools_planned_by_tools
  CHECK (array_to_string(planned_by, ' ') ~ '^([a-z][a-z0-9-]*(\.[a-z0-9-]+)+( |$))*$');
ALTER TABLE engine.due_tools ADD COLUMN planned_by_kinds text[] NOT NULL DEFAULT '{}'
  CHECK (planned_by_kinds <@ ARRAY['provider', 'visitor', 'member', 'live-ai-agent', 'import']::text[]);
COMMENT ON COLUMN engine.due_tools.planned_by IS
  'The tools whose calls plan this due tool''s events: a tenant''s transaction keeps one only when its caller may take one of their rights.';
COMMENT ON COLUMN engine.due_tools.planned_by_kinds IS
  'Principal kinds with no Role in the database that plan this due tool''s events in the platform''s own flows.';

UPDATE engine.due_tools SET planned_by = '{brands.email-domain.set}' WHERE tool = 'brands.email-domain.daily-check';
UPDATE engine.due_tools SET planned_by = '{conversations.update}' WHERE tool = 'conversations.snooze.end';
UPDATE engine.due_tools SET planned_by = '{tickets.create,tickets.update,conversations.send}', planned_by_kinds = '{provider,visitor,member,live-ai-agent}'
 WHERE tool = 'tickets.sla.warn';
UPDATE engine.due_tools SET planned_by = '{payments.subscriptions.create,payments.subscriptions.retry,payments.checkouts.complete}', planned_by_kinds = '{provider,visitor}'
 WHERE tool = 'payments.subscriptions.renew';
UPDATE engine.due_tools SET planned_by = '{tasks.create,tasks.update,tasks.reminders.set,tasks.complete,tasks.reopen,tasks.delete,tasks.restore,tasks.statuses.update}', planned_by_kinds = '{import}'
 WHERE tool = 'tasks.reminders.fire';
UPDATE engine.due_tools SET planned_by = '{tasks.recurrences.create,tasks.recurrences.update,tasks.recurrences.delete}'
 WHERE tool = 'tasks.recurrences.fire';
UPDATE engine.due_tools SET planned_by = '{workflows.publish}' WHERE tool = 'workflows.timed.fire';

CREATE OR REPLACE FUNCTION engine.schedule_event(p_key text, p_type text, p_record_kind text, p_record uuid, p_data jsonb, p_at timestamptz, p_tool text)
  RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_planners text[];
  v_kinds text[];
BEGIN
  IF t.account_id IS NULL OR (t.sub_account_id IS NULL AND p_tool IS NULL) THEN
    RAISE EXCEPTION 'a due event for workflows belongs to a Sub-account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF EXISTS (SELECT 1 FROM engine.platform_tools pt WHERE pt.tool = p_tool OR pt.key = p_key) THEN
    RETURN;
  END IF;
  IF p_tool IS NOT NULL AND t.principal_kind IS DISTINCT FROM 'system' THEN
    SELECT d.planned_by, d.planned_by_kinds INTO v_planners, v_kinds FROM engine.due_tools d WHERE d.tool = p_tool;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'only the platform hands a due event to %', p_tool USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NOT (t.principal_kind = ANY (v_kinds) OR EXISTS (SELECT 1 FROM unnest(v_planners) p WHERE permissions.caller_may_tool(p))) THEN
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

CREATE FUNCTION engine.due_take(p_event uuid) RETURNS boolean
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
BEGIN
  IF t.account_id IS NULL OR t.principal_kind IS DISTINCT FROM 'system' THEN
    RAISE EXCEPTION 'only the platform''s own job takes a due record' USING ERRCODE = 'insufficient_privilege';
  END IF;
  DELETE FROM engine.scheduled_event s
   WHERE s.account_id = t.account_id AND s.sub_account_id IS NOT DISTINCT FROM t.sub_account_id
     AND s.event_id = p_event AND s.tool IS NOT NULL AND s.run_at <= now();
  RETURN FOUND;
END
$$;
REVOKE ALL ON FUNCTION engine.due_take(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION engine.due_take(uuid) TO mados_app;

CREATE OR REPLACE FUNCTION engine.set_trigger_listener(p_key text, p_tool text, p_types text[], p_triggers jsonb, p_data jsonb)
  RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_planners text[];
BEGIN
  IF t.account_id IS NULL OR t.sub_account_id IS NULL THEN
    RAISE EXCEPTION 'a trigger listener belongs to a Sub-account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT d.planned_by INTO v_planners FROM engine.due_tools d WHERE d.tool = p_tool;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'only the modules'' timed work listens to triggers, not %', p_tool USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF t.principal_kind IS DISTINCT FROM 'system' AND NOT EXISTS (SELECT 1 FROM unnest(v_planners) p WHERE permissions.caller_may_tool(p)) THEN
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
     AND (t.principal_kind = 'system'
          OR EXISTS (SELECT 1 FROM engine.due_tools d, unnest(d.planned_by) p WHERE d.tool = l.tool AND permissions.caller_may_tool(p)));
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END
$$;
