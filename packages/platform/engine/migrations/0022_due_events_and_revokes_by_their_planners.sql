-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE OR REPLACE FUNCTION engine.grant_revoked(p_grant text) RETURNS integer
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_own text := CASE WHEN t.principal_kind = 'user' AND t.on_behalf_of IS NULL THEN t.principal_id END;
  v_admin boolean;
  v_marked integer;
BEGIN
  IF t.account_id IS NULL OR NOT permissions.caller_may_tool('grants.revoke') THEN
    RAISE EXCEPTION 'only a caller who may revoke Grants marks their versions' USING ERRCODE = 'insufficient_privilege';
  END IF;
  v_admin := permissions.caller_may_tool('users.remove');
  UPDATE engine.workflow_version w SET grant_revoked_at = now()
   WHERE w.account_id = t.account_id AND w.publisher_role -> 'grant' ->> 'id' = p_grant AND w.grant_revoked_at IS NULL
     AND (w.sub_account_id = ANY (t.sub_account_ids) OR (w.sub_account_id IS NULL AND t.sub_account_id IS NULL))
     AND (v_admin OR (v_own IS NOT NULL AND w.publisher_user_id::text = v_own));
  GET DIAGNOSTICS v_marked = ROW_COUNT;
  RETURN v_marked;
END
$$;

ALTER TABLE engine.due_tools ADD COLUMN planned_by text CHECK (planned_by ~ '^[a-z][a-z0-9-]*(\.[a-z0-9-]+)+$');
COMMENT ON COLUMN engine.due_tools.planned_by IS
  'The tool whose call plans this due tool''s events: a tenant''s transaction keeps one only when its caller may take that tool''s own right. Null: the due tool judges from its place''s state alone whether its time came.';

UPDATE engine.due_tools SET planned_by = 'workflows.publish' WHERE tool = 'workflows.timed.fire';

CREATE OR REPLACE FUNCTION engine.schedule_event(p_key text, p_type text, p_record_kind text, p_record uuid, p_data jsonb, p_at timestamptz, p_tool text)
  RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_planner text;
BEGIN
  IF t.account_id IS NULL OR (t.sub_account_id IS NULL AND p_tool IS NULL) THEN
    RAISE EXCEPTION 'a due event for workflows belongs to a Sub-account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF EXISTS (SELECT 1 FROM engine.platform_tools pt WHERE pt.tool = p_tool OR pt.key = p_key) THEN
    RETURN;
  END IF;
  IF p_tool IS NOT NULL AND t.principal_kind IS DISTINCT FROM 'system' THEN
    SELECT d.planned_by INTO v_planner FROM engine.due_tools d WHERE d.tool = p_tool;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'only the platform hands a due event to %', p_tool USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF v_planner IS NOT NULL AND NOT permissions.caller_may_tool(v_planner) THEN
      RAISE EXCEPTION 'only a caller who may take %''s right hands a due event to %', v_planner, p_tool USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;
  INSERT INTO engine.scheduled_event (sub_account_id, account_id, key, type, record_kind, record_id, data, run_at, tool)
  VALUES (t.sub_account_id, t.account_id, p_key, p_type, p_record_kind, p_record, coalesce(p_data, '{}'), p_at, p_tool)
  ON CONFLICT (sub_account_id, account_id, key) DO UPDATE
    SET type = excluded.type, record_kind = excluded.record_kind, record_id = excluded.record_id, data = excluded.data,
        run_at = excluded.run_at, tool = excluded.tool, event_id = NULL, attempts = 0;
END
$$;
