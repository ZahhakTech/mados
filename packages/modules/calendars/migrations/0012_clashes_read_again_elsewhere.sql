-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION calendars_recheck_clashes_elsewhere(p_user_ids uuid[], p_from timestamptz, p_to timestamptz) RETURNS void
  LANGUAGE sql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
    UPDATE engine.scheduled_event s SET run_at = now()
     WHERE tenancy.account_id() IS NOT NULL
       AND s.account_id = tenancy.account_id()
       AND s.sub_account_id IS NOT NULL
       AND (s.sub_account_id = ANY (tenancy.sub_account_ids())) IS NOT TRUE
       AND s.key = 'calendars.clashes-recheck'
       AND s.run_at > now()
       AND EXISTS (
             SELECT 1 FROM public.bookings b
              WHERE b.account_id = s.account_id AND b.sub_account_id = s.sub_account_id
                AND b.user_ids && p_user_ids
                AND b.status <> 'cancelled' AND (b.status <> 'held' OR b.hold_expires_at > now())
                AND b.start_at < p_to
                AND coalesce(b.series_end_at, CASE WHEN b.recurrence IS NULL THEN b.end_at ELSE 'infinity'::timestamptz END) > p_from)
  $$;
REVOKE ALL ON FUNCTION calendars_recheck_clashes_elsewhere(uuid[], timestamptz, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION calendars_recheck_clashes_elsewhere(uuid[], timestamptz, timestamptz) TO mados_app;

INSERT INTO engine.due_tools (tool, why, planned_by, planned_by_kinds) VALUES
  ('calendars.bookings.clashes.recheck', 'A Sub-account''s bookings read again against the Account''s other Sub-accounts, once its soonest clash is over or a booking it clashed with changed there: its Needs attention item is kept as it stands.',
   '{calendars.bookings.clashes.check,calendars.bookings.clashes.recheck,calendars.bookings.cancel,calendars.bookings.reschedule,clients.restore,activity-log.undo}',
   '{visitor,member,live-ai-agent}');
