-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE engine.trigger_listener (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  key text NOT NULL CHECK (char_length(key) BETWEEN 1 AND 200),
  tool text NOT NULL REFERENCES engine.due_tools (tool),
  types text[] NOT NULL CHECK (cardinality(types) BETWEEN 1 AND 20),
  triggers jsonb NOT NULL CHECK (jsonb_typeof(triggers) = 'array'),
  data jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(data) = 'object'),
  PRIMARY KEY (sub_account_id, account_id, key)
);
CREATE INDEX trigger_listener_types ON engine.trigger_listener USING gin (types);
ALTER TABLE engine.trigger_listener ENABLE ROW LEVEL SECURITY;
ALTER TABLE engine.trigger_listener FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON engine.trigger_listener TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_read ON engine.trigger_listener FOR SELECT TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT ON engine.trigger_listener TO mados_app;

CREATE FUNCTION engine.set_trigger_listener(p_key text, p_tool text, p_types text[], p_triggers jsonb, p_data jsonb)
  RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_right text;
BEGIN
  IF t.account_id IS NULL OR t.sub_account_id IS NULL THEN
    RAISE EXCEPTION 'a trigger listener belongs to a Sub-account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT coalesce(d.planned_by, d.tool) INTO v_right FROM engine.due_tools d WHERE d.tool = p_tool;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'only the modules'' timed work listens to triggers, not %', p_tool USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF t.principal_kind IS DISTINCT FROM 'system' AND NOT permissions.caller_may_tool(v_right) THEN
    RAISE EXCEPTION 'only a caller who may take %''s right sets a listener for %', v_right, p_tool USING ERRCODE = 'insufficient_privilege';
  END IF;
  INSERT INTO engine.trigger_listener (sub_account_id, account_id, key, tool, types, triggers, data)
  VALUES (t.sub_account_id, t.account_id, p_key, p_tool, p_types, coalesce(p_triggers, '[]'), coalesce(p_data, '{}'))
  ON CONFLICT (sub_account_id, account_id, key) DO UPDATE
    SET tool = excluded.tool, types = excluded.types, triggers = excluded.triggers, data = excluded.data;
END
$$;

CREATE FUNCTION engine.drop_trigger_listeners(p_key text) RETURNS integer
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
          OR permissions.caller_may_tool((SELECT coalesce(d.planned_by, d.tool) FROM engine.due_tools d WHERE d.tool = l.tool)));
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END
$$;

REVOKE ALL ON FUNCTION engine.set_trigger_listener(text, text, text[], jsonb, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION engine.drop_trigger_listeners(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION engine.set_trigger_listener(text, text, text[], jsonb, jsonb) TO mados_app;
GRANT EXECUTE ON FUNCTION engine.drop_trigger_listeners(text) TO mados_app;
