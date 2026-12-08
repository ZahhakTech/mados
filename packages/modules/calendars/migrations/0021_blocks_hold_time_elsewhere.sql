-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE OR REPLACE FUNCTION calendars_users_busy_elsewhere(p_user_ids uuid[], p_from timestamptz, p_to timestamptz)
  RETURNS TABLE (
    user_ids uuid[],
    start_at timestamptz,
    end_at timestamptz,
    buffer_before integer,
    buffer_after integer,
    recurrence jsonb,
    exceptions jsonb
  )
  LANGUAGE sql STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT ARRAY(SELECT u FROM unnest(b.user_ids) AS u WHERE u = ANY (p_user_ids)), b.start_at, b.end_at, b.buffer_before, b.buffer_after, b.recurrence, b.exceptions
    FROM public.bookings b
    WHERE tenancy.account_id() IS NOT NULL
      AND b.account_id = tenancy.account_id()
      AND NOT (b.sub_account_id = ANY (tenancy.sub_account_ids()))
      AND tenancy.sub_account_live(b.account_id, b.sub_account_id)
      AND b.user_ids && p_user_ids
      AND b.status <> 'cancelled' AND (b.status <> 'held' OR b.hold_expires_at > now())
      AND b.start_at < p_to
      AND coalesce(b.series_end_at, CASE WHEN b.recurrence IS NULL THEN b.end_at ELSE 'infinity'::timestamptz END) > p_from
    UNION ALL
    SELECT ARRAY[(o.data->>'userId')::uuid], (e->>'start')::timestamptz, (e->>'end')::timestamptz, 0, 0, NULL::jsonb, '[]'::jsonb
    FROM public.calendar_objects o, jsonb_array_elements(coalesce(o.data->'busy', '[]'::jsonb)) AS e
    WHERE tenancy.account_id() IS NOT NULL
      AND o.account_id = tenancy.account_id()
      AND NOT (o.sub_account_id = ANY (tenancy.sub_account_ids()))
      AND tenancy.sub_account_live(o.account_id, o.sub_account_id)
      AND o.kind = 'calendar-connection' AND o.deleted_at IS NULL
      AND o.data->>'kind' = 'calendar' AND o.data->>'status' <> 'disconnected'
      AND o.data->>'userId' = ANY (p_user_ids::text[])
      AND EXISTS (SELECT 1 FROM jsonb_array_elements(o.data->'calendars') AS c WHERE c->>'id' = e->>'calendarId' AND (c->>'blocks')::boolean)
      AND (e->>'start')::timestamptz < p_to AND (e->>'end')::timestamptz > p_from
    UNION ALL
    SELECT ARRAY[(o.data->>'userId')::uuid], (o.data->>'start')::timestamptz, (o.data->>'end')::timestamptz, 0, 0,
           CASE WHEN jsonb_typeof(o.data->'recurrence') = 'object' THEN jsonb_strip_nulls(jsonb_build_object(
             'rule', o.data->'recurrence'->'rule',
             'timeZone', o.data->'recurrence'->'timeZone',
             'startsOn', o.data->'recurrence'->'startsOn',
             'startsAt', o.data->'recurrence'->'startsAt',
             'count', o.data->'recurrence'->'count',
             'until', o.data->'recurrence'->'until',
             'exceptDates', coalesce(o.data->'recurrence'->'exceptDates', '[]'::jsonb),
             'durationMinutes', o.data->'recurrence'->'durationMinutes')) END,
           '[]'::jsonb
    FROM public.calendar_objects o
    WHERE tenancy.account_id() IS NOT NULL
      AND o.account_id = tenancy.account_id()
      AND NOT (o.sub_account_id = ANY (tenancy.sub_account_ids()))
      AND tenancy.sub_account_live(o.account_id, o.sub_account_id)
      AND o.kind = 'calendar-block' AND o.deleted_at IS NULL
      AND o.data->>'userId' = ANY (p_user_ids::text[])
      AND EXISTS (
            SELECT 1 FROM public.users u
             WHERE u.account_id = o.account_id AND u.id = (o.data->>'userId')::uuid AND u.deactivated_at IS NULL
               AND (u.reach = 'all' OR (u.reach = 'chosen' AND EXISTS (
                     SELECT 1 FROM public.user_reach r WHERE r.account_id = u.account_id AND r.sub_account_id = o.sub_account_id AND r.user_id = u.id))))
      AND (o.data->>'start')::timestamptz < p_to AND (o.data->>'lastEnd')::timestamptz > p_from
  $$;
