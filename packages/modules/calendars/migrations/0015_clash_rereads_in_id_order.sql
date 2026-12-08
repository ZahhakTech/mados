-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE OR REPLACE FUNCTION calendars_recheck_clashes_in(p_account_id uuid, p_outside uuid[], p_user_ids uuid[], p_from timestamptz, p_to timestamptz) RETURNS void
  LANGUAGE plpgsql VOLATILE
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_again boolean := false;
BEGIN
  PERFORM 1 FROM engine.scheduled_event s
    WHERE s.account_id = p_account_id
      AND s.sub_account_id IS NOT NULL
      AND s.key = 'calendars.clashes-recheck'
      AND (s.sub_account_id = ANY (p_outside)
           OR EXISTS (
                SELECT 1 FROM public.bookings b
                 WHERE b.account_id = s.account_id AND b.sub_account_id = s.sub_account_id
                   AND b.user_ids && p_user_ids
                   AND b.start_at < p_to
                   AND coalesce(b.series_end_at, CASE WHEN b.recurrence IS NULL THEN b.end_at ELSE 'infinity'::timestamptz END) > p_from))
    ORDER BY s.sub_account_id
    FOR UPDATE OF s;
  LOOP
    UPDATE engine.scheduled_event s SET run_at = least(s.run_at, now())
     WHERE s.account_id = p_account_id
       AND s.sub_account_id IS NOT NULL
       AND (s.sub_account_id = ANY (p_outside)) IS NOT TRUE
       AND s.key = 'calendars.clashes-recheck'
       AND (NOT v_again OR s.run_at > now())
       AND tenancy.sub_account_live(s.account_id, s.sub_account_id)
       AND EXISTS (
             SELECT 1 FROM public.bookings b
              WHERE b.account_id = s.account_id AND b.sub_account_id = s.sub_account_id
                AND b.user_ids && p_user_ids
                AND b.status <> 'cancelled' AND (b.status <> 'held' OR b.hold_expires_at > now())
                AND b.start_at < p_to
                AND coalesce(b.series_end_at, CASE WHEN b.recurrence IS NULL THEN b.end_at ELSE 'infinity'::timestamptz END) > p_from);
    EXIT WHEN v_again AND NOT FOUND;
    v_again := true;
  END LOOP;
END
$$;
