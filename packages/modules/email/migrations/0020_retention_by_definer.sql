-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

REVOKE DELETE ON email_events FROM mados_app;

CREATE FUNCTION public.email_events_purge(p_keep_days integer, p_limit integer) RETURNS integer
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_removed integer;
BEGIN
  IF t.principal_kind IS DISTINCT FROM 'system' OR t.account_id IS NULL OR t.sub_account_id IS NULL
     OR NOT permissions.caller_may_tool('email.retention.purge') THEN
    RAISE EXCEPTION 'only the platform''s retention run removes email events' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_keep_days IS NULL OR p_keep_days < 90 THEN
    RAISE EXCEPTION 'email events are kept at least 90 days' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  DELETE FROM public.email_events e
   WHERE (e.sub_account_id, e.account_id, e.id) IN (
     SELECT x.sub_account_id, x.account_id, x.id FROM public.email_events x
      WHERE x.sub_account_id = t.sub_account_id AND x.account_id = t.account_id
        AND x.at < now() - make_interval(days => p_keep_days)
        AND x.type IN ('accepted', 'delivered', 'deferred', 'opened', 'clicked')
      LIMIT greatest(p_limit, 0)
      FOR UPDATE SKIP LOCKED);
  GET DIAGNOSTICS v_removed = ROW_COUNT;
  RETURN v_removed;
END
$$;
REVOKE ALL ON FUNCTION public.email_events_purge(integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.email_events_purge(integer, integer) TO mados_app;
