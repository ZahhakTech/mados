-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION engine.history_purge(p_keep_days integer, p_limit integer) RETURNS integer
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
DECLARE
  n integer;
BEGIN
  IF tenancy.principal_kind() IS DISTINCT FROM 'system' OR tenancy.account_id() IS NULL OR tenancy.sub_account_id() IS NULL THEN
    RAISE EXCEPTION 'only the platform''s retention run removes workflow history' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_keep_days IS NULL OR p_keep_days < 30 THEN
    RAISE EXCEPTION 'workflow history is kept at least 30 days' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  DELETE FROM engine.history h
   USING (SELECT x.day, x.enrollment_id, x.seq FROM engine.history x
           WHERE x.sub_account_id = tenancy.sub_account_id() AND x.account_id = tenancy.account_id()
             AND x.day < (now() AT TIME ZONE 'UTC')::date - p_keep_days
           LIMIT greatest(p_limit, 0)) g
   WHERE h.sub_account_id = tenancy.sub_account_id() AND h.account_id = tenancy.account_id()
     AND h.day = g.day AND h.enrollment_id = g.enrollment_id AND h.seq = g.seq;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END
$$;
REVOKE ALL ON FUNCTION engine.history_purge(integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION engine.history_purge(integer, integer) TO mados_app;
