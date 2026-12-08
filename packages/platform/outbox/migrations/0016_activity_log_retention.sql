-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION public.activity_log_purge(p_keep_days integer, p_limit integer) RETURNS integer
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_account uuid := tenancy.account_id();
  v_sub uuid := tenancy.sub_account_id();
  v_ids uuid[];
BEGIN
  IF tenancy.principal_kind() IS DISTINCT FROM 'system' OR v_account IS NULL OR v_sub IS NULL THEN
    RAISE EXCEPTION 'only the platform''s retention run removes Activity log entries' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_keep_days IS NULL OR p_keep_days < 90 THEN
    RAISE EXCEPTION 'the Activity log is kept at least 90 days' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT array_agg(e.id) INTO v_ids FROM (
    SELECT e.id FROM public.activity_log e
     WHERE e.account_id = v_account AND e.sub_account_id = v_sub AND e.at < now() - make_interval(days => p_keep_days)
       AND e.action NOT LIKE 'consent.%' AND e.action NOT LIKE 'payments.%'
       AND NOT EXISTS (SELECT 1 FROM public.activity_log_open o WHERE o.account_id = e.account_id AND o.entry_id = e.id)
     ORDER BY e.at
     LIMIT greatest(p_limit, 0)
     FOR UPDATE SKIP LOCKED) e;
  IF v_ids IS NULL THEN
    RETURN 0;
  END IF;
  UPDATE public.activity_log SET undo_of = NULL WHERE account_id = v_account AND undo_of = ANY (v_ids) AND NOT (id = ANY (v_ids));
  DELETE FROM public.activity_log_lines WHERE account_id = v_account AND entry_id = ANY (v_ids);
  DELETE FROM public.activity_log WHERE account_id = v_account AND id = ANY (v_ids);
  RETURN cardinality(v_ids);
END
$$;
REVOKE ALL ON FUNCTION public.activity_log_purge(integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.activity_log_purge(integer, integer) TO mados_app;
