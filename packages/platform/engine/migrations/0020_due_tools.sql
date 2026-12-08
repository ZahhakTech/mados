-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE engine.due_tools (
  tool text PRIMARY KEY CHECK (tool ~ '^[a-z][a-z0-9-]*(\.[a-z0-9-]+)+$'),
  why text NOT NULL CHECK (btrim(why) <> '')
);
ALTER TABLE engine.due_tools ENABLE ROW LEVEL SECURITY;
ALTER TABLE engine.due_tools FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON engine.due_tools TO mados_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON engine.due_tools FROM PUBLIC;

INSERT INTO engine.due_tools (tool, why) VALUES
  ('brands.email-domain.daily-check', 'A Brand''s email domain checked once a day while it is set.'),
  ('conversations.snooze.end', 'A snoozed conversation back in the inbox at its time.'),
  ('tickets.sla.warn', 'A ticket''s SLA warning before its target.'),
  ('payments.subscriptions.renew', 'A subscription renewed at its period''s end, or retried after a failed payment.'),
  ('tasks.reminders.fire', 'A Task''s reminder at its time.'),
  ('tasks.recurrences.fire', 'A repeating Task''s next occurrence at its time.'),
  ('workflows.timed.fire', 'A workflow''s timed trigger at its time.');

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
  IF p_tool IS NOT NULL AND t.principal_kind IS DISTINCT FROM 'system'
     AND NOT EXISTS (SELECT 1 FROM engine.due_tools d WHERE d.tool = p_tool) THEN
    RAISE EXCEPTION 'only the platform hands a due event to %', p_tool USING ERRCODE = 'insufficient_privilege';
  END IF;
  INSERT INTO engine.scheduled_event (sub_account_id, account_id, key, type, record_kind, record_id, data, run_at, tool)
  VALUES (t.sub_account_id, t.account_id, p_key, p_type, p_record_kind, p_record, coalesce(p_data, '{}'), p_at, p_tool)
  ON CONFLICT (sub_account_id, account_id, key) DO UPDATE
    SET type = excluded.type, record_kind = excluded.record_kind, record_id = excluded.record_id, data = excluded.data,
        run_at = excluded.run_at, tool = excluded.tool, event_id = NULL, attempts = 0;
END
$$;
