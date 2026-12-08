-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION public.platform_raise_retention_due(p_limit integer) RETURNS integer
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_at timestamptz := (date_trunc('day', (now() AT TIME ZONE 'UTC') - interval '3 hours') + interval '27 hours') AT TIME ZONE 'UTC';
  v_key text := 'privacy.retention-nightly:' || to_char(v_at AT TIME ZONE 'UTC', 'YYYY-MM-DD');
  v integer;
BEGIN
  IF EXISTS (SELECT 1 FROM engine.scheduled_event WHERE run_at = v_at AND key = v_key) THEN
    RETURN 0;
  END IF;
  INSERT INTO engine.scheduled_event (sub_account_id, account_id, key, type, data, run_at, tool)
  SELECT sa.id, sa.account_id, v_key, 'privacy.retention-nightly', '{}'::jsonb, v_at, 'retention.run'
    FROM public.sub_accounts sa
    JOIN public.accounts a ON a.id = sa.account_id AND a.closed_at IS NULL
   WHERE sa.deleted_at IS NULL
  ON CONFLICT (sub_account_id, account_id, key) DO NOTHING;
  GET DIAGNOSTICS v = ROW_COUNT;
  RETURN v;
END
$$;
REVOKE ALL ON FUNCTION public.platform_raise_retention_due(integer) FROM PUBLIC;

INSERT INTO engine.platform_tools (tool, key, why, raises) VALUES
  ('retention.run', 'privacy.retention-nightly', 'Removes each Sub-account''s data past the retention it chose, once a night, through the module that keeps each kind.', 'public.platform_raise_retention_due');
