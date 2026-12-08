-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE UNLOGGED TABLE tool_ingress_quota (
  account_id uuid NOT NULL,
  key_id text NOT NULL,
  place uuid NOT NULL,
  free_at timestamptz NOT NULL,
  PRIMARY KEY (account_id, key_id, place)
);
ALTER TABLE tool_ingress_quota ENABLE ROW LEVEL SECURITY;
ALTER TABLE tool_ingress_quota FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON tool_ingress_quota TO mados_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON tool_ingress_quota FROM PUBLIC;

CREATE FUNCTION public.tool_ingress_quota_take(p_operation text, p_key text, p_calls integer, p_seconds integer) RETURNS integer
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_now timestamptz := clock_timestamp();
  v_step interval;
  v_burst interval;
  v_free timestamptz;
BEGIN
  IF t.account_id IS NULL OR t.principal_kind IS DISTINCT FROM 'provider' OR t.principal_id IS NULL THEN
    RETURN 0;
  END IF;
  IF p_key IS NULL OR p_key !~ '^[A-Za-z0-9._:-]{1,200}$' THEN
    RAISE EXCEPTION 'an ingress quota key is 1 to 200 letters, digits, dots, colons, dashes or underscores' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_calls IS NULL OR p_calls < 1 OR p_seconds IS NULL OR p_seconds < 1 THEN
    RAISE EXCEPTION 'a quota is a number of calls in a number of seconds' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_operation IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.tool_operations o
     WHERE o.account_id = t.account_id AND o.sub_account_id IS NOT DISTINCT FROM t.sub_account_id
       AND o.principal_kind = 'provider' AND o.principal_id = t.principal_id AND o.operation_id = p_operation AND o.state = 'done') THEN
    RETURN 0;
  END IF;
  v_step := make_interval(secs => p_seconds::double precision / p_calls);
  v_burst := make_interval(secs => p_seconds) - v_step;
  INSERT INTO public.tool_ingress_quota AS q (account_id, key_id, place, free_at)
  VALUES (t.account_id, p_key, coalesce(t.sub_account_id, t.account_id), v_now + v_step)
  ON CONFLICT (account_id, key_id, place) DO UPDATE
    SET free_at = greatest(q.free_at, v_now) + v_step
    WHERE greatest(q.free_at, v_now) <= v_now + v_burst
  RETURNING q.free_at INTO v_free;
  IF FOUND THEN
    RETURN 0;
  END IF;
  SELECT q.free_at INTO v_free FROM public.tool_ingress_quota q
   WHERE q.account_id = t.account_id AND q.key_id = p_key AND q.place = coalesce(t.sub_account_id, t.account_id);
  RETURN greatest(1, ceil(extract(epoch FROM (v_free - v_burst - v_now)))::integer);
END
$$;
REVOKE ALL ON FUNCTION public.tool_ingress_quota_take(text, text, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.tool_ingress_quota_take(text, text, integer, integer) TO mados_app;
