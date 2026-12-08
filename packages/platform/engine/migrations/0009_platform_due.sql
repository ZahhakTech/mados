-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE engine.platform_tools (
  tool text PRIMARY KEY CHECK (tool ~ '^[a-z][a-z0-9-]*(\.[a-z0-9-]+)+$'),
  why text NOT NULL CHECK (btrim(why) <> '')
);
ALTER TABLE engine.platform_tools ENABLE ROW LEVEL SECURITY;
ALTER TABLE engine.platform_tools FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON engine.platform_tools TO mados_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON engine.platform_tools FROM PUBLIC;
INSERT INTO engine.platform_tools (tool, why) VALUES
  ('records.trash.purge', 'Purges a Sub-account''s trash for good, 30 days after a Record went there.'),
  ('accounts.close.final', 'Makes a closed Account''s close final 30 days on: writes off its promotional credit and purges its data.');

CREATE OR REPLACE FUNCTION engine.schedule_event(p_key text, p_type text, p_record_kind text, p_record uuid, p_data jsonb, p_at timestamptz, p_tool text)
  RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
BEGIN
  IF tenancy.account_id() IS NULL OR (tenancy.sub_account_id() IS NULL AND p_tool IS NULL) THEN
    RAISE EXCEPTION 'a due event for workflows belongs to a Sub-account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_tool IS NOT NULL AND EXISTS (SELECT 1 FROM engine.platform_tools t WHERE t.tool = p_tool) THEN
    RETURN;
  END IF;
  INSERT INTO engine.scheduled_event (sub_account_id, account_id, key, type, record_kind, record_id, data, run_at, tool)
  VALUES (tenancy.sub_account_id(), tenancy.account_id(), p_key, p_type, p_record_kind, p_record, coalesce(p_data, '{}'), p_at, p_tool)
  ON CONFLICT (sub_account_id, account_id, key) DO UPDATE
    SET type = excluded.type, record_kind = excluded.record_kind, record_id = excluded.record_id, data = excluded.data,
        run_at = excluded.run_at, tool = excluded.tool, event_id = NULL, attempts = 0;
END
$$;

CREATE FUNCTION engine.raise_platform_due(p_limit integer) RETURNS integer
  LANGUAGE plpgsql
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
DECLARE
  v_trash integer;
  v_final integer;
BEGIN
  INSERT INTO engine.scheduled_event (sub_account_id, account_id, key, type, data, run_at, tool)
  SELECT d.sub_account_id, d.account_id, 'records.trash-purge', 'records.trash-purge', jsonb_build_object('before', now() - interval '30 days'), now(), 'records.trash.purge'
    FROM (SELECT DISTINCT r.sub_account_id, r.account_id
            FROM (SELECT sub_account_id, account_id FROM public.records
                   WHERE deleted_at IS NOT NULL AND deleted_at < now() - interval '30 days' ORDER BY deleted_at LIMIT p_limit) r) d
    JOIN public.sub_accounts s ON s.id = d.sub_account_id AND s.account_id = d.account_id AND s.deleted_at IS NULL
    JOIN public.accounts a ON a.id = d.account_id AND a.closed_at IS NULL
  ON CONFLICT (sub_account_id, account_id, key) DO NOTHING;
  GET DIAGNOSTICS v_trash = ROW_COUNT;
  INSERT INTO engine.scheduled_event (sub_account_id, account_id, key, type, data, run_at, tool)
  SELECT NULL, a.id, 'accounts.close-final', 'accounts.close-final', jsonb_build_object('closedAt', a.closed_at), now(), 'accounts.close.final'
    FROM public.accounts a WHERE a.closed_at < now() - interval '30 days' AND a.purged_at IS NULL
  ON CONFLICT (sub_account_id, account_id, key) DO NOTHING;
  GET DIAGNOSTICS v_final = ROW_COUNT;
  RETURN v_trash + v_final;
END
$$;
REVOKE ALL ON FUNCTION engine.raise_platform_due(integer) FROM PUBLIC;
