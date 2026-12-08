-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION calendars_recheck_clashes_trashing(p_user_ids uuid[], p_from timestamptz, p_to timestamptz) RETURNS void
  LANGUAGE sql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
    UPDATE engine.scheduled_event s
       SET data = jsonb_set(s.data, '{toldOf}', coalesce(s.data->'toldOf', '[]'::jsonb) || to_jsonb(tenancy.sub_account_id()::text))
     WHERE tenancy.sub_account_id() IS NOT NULL
       AND s.account_id = tenancy.account_id()
       AND s.sub_account_id IS NOT NULL
       AND (s.sub_account_id = ANY (tenancy.sub_account_ids())) IS NOT TRUE
       AND s.key = 'calendars.clashes-recheck'
       AND NOT (coalesce(s.data->'toldOf', '[]'::jsonb) ? tenancy.sub_account_id()::text)
       AND tenancy.sub_account_live(s.account_id, s.sub_account_id)
       AND EXISTS (
             SELECT 1 FROM public.bookings b
              WHERE b.account_id = s.account_id AND b.sub_account_id = s.sub_account_id
                AND b.user_ids && p_user_ids
                AND b.status <> 'cancelled' AND (b.status <> 'held' OR b.hold_expires_at > now())
                AND b.start_at < p_to
                AND coalesce(b.series_end_at, CASE WHEN b.recurrence IS NULL THEN b.end_at ELSE 'infinity'::timestamptz END) > p_from);
    SELECT public.calendars_recheck_clashes_in(tenancy.account_id(), tenancy.sub_account_ids(), p_user_ids, p_from, p_to);
  $$;
REVOKE ALL ON FUNCTION calendars_recheck_clashes_trashing(uuid[], timestamptz, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION calendars_recheck_clashes_trashing(uuid[], timestamptz, timestamptz) TO mados_app;

CREATE FUNCTION calendars_retell_clashes_elsewhere() RETURNS void
  LANGUAGE sql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
    UPDATE engine.scheduled_event s
       SET run_at = now(), data = jsonb_set(s.data, '{toldOf}', coalesce(s.data->'toldOf', '[]'::jsonb) - tenancy.sub_account_id()::text)
     WHERE tenancy.sub_account_id() IS NOT NULL
       AND s.account_id = tenancy.account_id()
       AND s.sub_account_id IS NOT NULL
       AND (s.sub_account_id = ANY (tenancy.sub_account_ids())) IS NOT TRUE
       AND s.key = 'calendars.clashes-recheck'
       AND coalesce(s.data->'toldOf', '[]'::jsonb) ? tenancy.sub_account_id()::text
       AND tenancy.sub_account_live(s.account_id, s.sub_account_id)
       AND coalesce(permissions.caller_may_tool('calendars.bookings.clashes.check'), false);
  $$;
REVOKE ALL ON FUNCTION calendars_retell_clashes_elsewhere() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION calendars_retell_clashes_elsewhere() TO mados_app;
