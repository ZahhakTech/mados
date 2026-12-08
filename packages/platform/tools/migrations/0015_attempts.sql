-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE tool_attempts (
  account_id uuid NOT NULL,
  place uuid NOT NULL,
  key_sha256 text NOT NULL CHECK (key_sha256 ~ '^[0-9a-f]{64}$'),
  failures integer NOT NULL DEFAULT 0 CHECK (failures >= 0),
  last_at timestamptz,
  paused_until timestamptz,
  told_at timestamptz,
  PRIMARY KEY (account_id, place, key_sha256)
);
ALTER TABLE tool_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE tool_attempts FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON tool_attempts TO mados_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON tool_attempts FROM PUBLIC;

CREATE FUNCTION public.tool_attempt_count(p_key text, p_whole_account boolean, p_slow_after integer, p_pause_after integer, p_pause_ms bigint, p_quiet_ms bigint)
  RETURNS TABLE (counted boolean, n integer, wait integer)
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_place uuid;
  v_now timestamptz := clock_timestamp();
  v_row public.tool_attempts;
  v_n integer;
BEGIN
  IF t.account_id IS NULL OR t.principal_kind IS NULL THEN
    RAISE EXCEPTION 'an attempt is counted inside a tenant transaction' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_key IS NULL OR p_key !~ '^[0-9a-f]{64}$' OR p_whole_account IS NULL THEN
    RAISE EXCEPTION 'an attempt''s key is a SHA-256, in hex' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_pause_after IS NULL OR p_pause_after < 1 OR p_pause_ms IS NULL OR p_pause_ms < 1 OR p_quiet_ms IS NULL OR p_quiet_ms < 1
     OR (p_slow_after IS NOT NULL AND p_slow_after < 1) THEN
    RAISE EXCEPTION 'an attempt limit pauses after a number of attempts, for a while, and starts again after a quiet while' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  v_place := CASE WHEN p_whole_account THEN t.account_id ELSE coalesce(t.sub_account_id, t.account_id) END;
  INSERT INTO public.tool_attempts (account_id, place, key_sha256) VALUES (t.account_id, v_place, p_key) ON CONFLICT DO NOTHING;
  SELECT * INTO v_row FROM public.tool_attempts a
   WHERE a.account_id = t.account_id AND a.place = v_place AND a.key_sha256 = p_key
   FOR UPDATE;
  IF v_row.paused_until > v_now THEN
    RETURN QUERY SELECT false, v_row.failures, greatest(1, ceil(extract(epoch FROM v_row.paused_until - v_now)))::integer;
    RETURN;
  END IF;
  v_n := CASE WHEN v_row.last_at IS NULL OR v_row.last_at < v_now - make_interval(secs => p_quiet_ms / 1000.0) THEN 1 ELSE v_row.failures + 1 END;
  UPDATE public.tool_attempts a
     SET failures = v_n,
         last_at = v_now,
         told_at = CASE WHEN v_n = 1 THEN NULL ELSE a.told_at END,
         paused_until = CASE
           WHEN v_n >= p_pause_after THEN v_now + make_interval(secs => p_pause_ms / 1000.0)
           WHEN p_slow_after IS NOT NULL AND v_n >= p_slow_after THEN v_now + make_interval(secs => (v_n - p_slow_after + 1) * 30)
           ELSE NULL END
   WHERE a.account_id = t.account_id AND a.place = v_place AND a.key_sha256 = p_key;
  RETURN QUERY SELECT true, v_n, 0;
END
$$;
REVOKE ALL ON FUNCTION public.tool_attempt_count(text, boolean, integer, integer, bigint, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.tool_attempt_count(text, boolean, integer, integer, bigint, bigint) TO mados_app;

CREATE FUNCTION public.tool_attempt_pass(p_key text, p_whole_account boolean, p_reset boolean) RETURNS void
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
BEGIN
  IF t.account_id IS NULL OR t.principal_kind IS NULL OR p_key IS NULL OR p_whole_account IS NULL OR p_reset IS NULL THEN
    RAISE EXCEPTION 'an attempt passes inside a tenant transaction' USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE public.tool_attempts a
     SET failures = CASE WHEN p_reset THEN 0 ELSE greatest(a.failures - 1, 0) END,
         paused_until = NULL,
         told_at = CASE WHEN p_reset THEN NULL ELSE a.told_at END
   WHERE a.account_id = t.account_id AND a.key_sha256 = p_key
     AND a.place = CASE WHEN p_whole_account THEN t.account_id ELSE coalesce(t.sub_account_id, t.account_id) END;
END
$$;
REVOKE ALL ON FUNCTION public.tool_attempt_pass(text, boolean, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.tool_attempt_pass(text, boolean, boolean) TO mados_app;

CREATE FUNCTION public.tool_attempt_tell(p_key text, p_whole_account boolean) RETURNS boolean
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
BEGIN
  IF t.account_id IS NULL OR t.principal_kind IS NULL OR p_key IS NULL OR p_whole_account IS NULL THEN
    RAISE EXCEPTION 'a pause is told inside a tenant transaction' USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE public.tool_attempts a SET told_at = clock_timestamp()
   WHERE a.account_id = t.account_id AND a.key_sha256 = p_key AND a.told_at IS NULL
     AND a.place = CASE WHEN p_whole_account THEN t.account_id ELSE coalesce(t.sub_account_id, t.account_id) END;
  RETURN FOUND;
END
$$;
REVOKE ALL ON FUNCTION public.tool_attempt_tell(text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.tool_attempt_tell(text, boolean) TO mados_app;
