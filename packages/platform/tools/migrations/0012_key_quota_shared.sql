-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE UNLOGGED TABLE tool_key_quota (
  account_id uuid NOT NULL,
  key_id text NOT NULL,
  place uuid NOT NULL,
  window_start timestamptz NOT NULL,
  used integer NOT NULL CHECK (used >= 1),
  PRIMARY KEY (account_id, key_id, place)
);
ALTER TABLE tool_key_quota ENABLE ROW LEVEL SECURITY;
ALTER TABLE tool_key_quota FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON tool_key_quota TO mados_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON tool_key_quota FROM PUBLIC;

CREATE FUNCTION public.tool_key_quota_take(p_calls integer, p_seconds integer) RETURNS integer
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_now timestamptz := clock_timestamp();
  v_span interval;
  v_start timestamptz;
  v_used integer;
BEGIN
  IF t.account_id IS NULL OR t.principal_kind IS DISTINCT FROM 'app' OR t.principal_id IS NULL THEN
    RETURN 0;
  END IF;
  IF p_calls IS NULL OR p_calls < 1 OR p_seconds IS NULL OR p_seconds < 1 THEN
    RAISE EXCEPTION 'a quota is a number of calls in a number of seconds' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  v_span := make_interval(secs => p_seconds);
  INSERT INTO public.tool_key_quota AS q (account_id, key_id, place, window_start, used)
  VALUES (t.account_id, t.principal_id, coalesce(t.sub_account_id, t.account_id), v_now, 1)
  ON CONFLICT (account_id, key_id, place) DO UPDATE
    SET window_start = CASE WHEN q.window_start + v_span <= v_now THEN v_now ELSE q.window_start END,
        used = CASE WHEN q.window_start + v_span <= v_now THEN 1 ELSE least(q.used, p_calls) + 1 END
  RETURNING q.window_start, q.used INTO v_start, v_used;
  IF v_used <= p_calls THEN
    RETURN 0;
  END IF;
  RETURN greatest(1, ceil(extract(epoch FROM (v_start + v_span - v_now)))::integer);
END
$$;
REVOKE ALL ON FUNCTION public.tool_key_quota_take(integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.tool_key_quota_take(integer, integer) TO mados_app;
