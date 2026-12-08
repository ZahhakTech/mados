-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE engine.scheduled_event ADD COLUMN tool text CHECK (tool <> '');
ALTER TABLE engine.scheduled_event DROP CONSTRAINT scheduled_event_pkey;
ALTER TABLE engine.scheduled_event ALTER COLUMN sub_account_id DROP NOT NULL;
ALTER TABLE engine.scheduled_event ADD CONSTRAINT scheduled_event_key UNIQUE NULLS NOT DISTINCT (sub_account_id, account_id, key);
ALTER TABLE engine.scheduled_event ADD CONSTRAINT scheduled_event_place CHECK (sub_account_id IS NOT NULL OR tool IS NOT NULL);

DROP POLICY app_read ON engine.scheduled_event;
CREATE POLICY app_read ON engine.scheduled_event FOR SELECT TO mados_app
  USING (account_id = tenancy.account_id() AND (sub_account_id IS NULL OR sub_account_id = ANY (tenancy.sub_account_ids())));

DROP FUNCTION engine.schedule_event(text, text, text, uuid, jsonb, timestamptz);

CREATE FUNCTION engine.schedule_event(p_key text, p_type text, p_record_kind text, p_record uuid, p_data jsonb, p_at timestamptz, p_tool text)
  RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
BEGIN
  IF tenancy.account_id() IS NULL OR (tenancy.sub_account_id() IS NULL AND p_tool IS NULL) THEN
    RAISE EXCEPTION 'a due event for workflows belongs to a Sub-account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  INSERT INTO engine.scheduled_event (sub_account_id, account_id, key, type, record_kind, record_id, data, run_at, tool)
  VALUES (tenancy.sub_account_id(), tenancy.account_id(), p_key, p_type, p_record_kind, p_record, coalesce(p_data, '{}'), p_at, p_tool)
  ON CONFLICT (sub_account_id, account_id, key) DO UPDATE
    SET type = excluded.type, record_kind = excluded.record_kind, record_id = excluded.record_id, data = excluded.data,
        run_at = excluded.run_at, tool = excluded.tool, event_id = NULL, attempts = 0;
END
$$;

CREATE OR REPLACE FUNCTION engine.cancel_events(p_key text) RETURNS integer
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
DECLARE n integer;
BEGIN
  DELETE FROM engine.scheduled_event
   WHERE account_id = tenancy.account_id() AND sub_account_id IS NOT DISTINCT FROM tenancy.sub_account_id()
     AND (key = p_key OR (right(p_key, 1) = '%' AND starts_with(key, left(p_key, -1))));
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END
$$;

REVOKE ALL ON FUNCTION engine.schedule_event(text, text, text, uuid, jsonb, timestamptz, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION engine.schedule_event(text, text, text, uuid, jsonb, timestamptz, text) TO mados_app;
