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
      AND EXISTS (SELECT 1 FROM public.sub_accounts s WHERE s.account_id = b.account_id AND s.id = b.sub_account_id AND s.deleted_at IS NULL)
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
      AND EXISTS (SELECT 1 FROM public.sub_accounts s WHERE s.account_id = o.account_id AND s.id = o.sub_account_id AND s.deleted_at IS NULL)
      AND o.kind = 'calendar-connection' AND o.deleted_at IS NULL
      AND o.data->>'kind' = 'calendar' AND o.data->>'status' <> 'disconnected'
      AND o.data->>'userId' = ANY (p_user_ids::text[])
      AND EXISTS (SELECT 1 FROM jsonb_array_elements(o.data->'calendars') AS c WHERE c->>'id' = e->>'calendarId' AND (c->>'blocks')::boolean)
      AND (e->>'start')::timestamptz < p_to AND (e->>'end')::timestamptz > p_from
  $$;
