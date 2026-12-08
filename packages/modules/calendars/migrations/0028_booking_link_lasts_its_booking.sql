-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION calendars_booking_link_lasts(p_booking uuid) RETURNS void
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_visit uuid;
  v_last timestamptz;
BEGIN
  IF t.account_id IS NULL OR t.sub_account_id IS NULL THEN
    RETURN;
  END IF;
  SELECT b.visit_id, CASE WHEN b.recurrence IS NULL THEN b.end_at ELSE b.series_end_at END INTO v_visit, v_last
    FROM public.bookings b WHERE b.sub_account_id = t.sub_account_id AND b.account_id = t.account_id AND b.id = p_booking;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  IF v_visit IS NOT NULL THEN
    SELECT max(w.end_at) INTO v_last FROM public.bookings w WHERE w.sub_account_id = t.sub_account_id AND w.account_id = t.account_id AND w.visit_id = v_visit;
  END IF;
  IF v_last IS NULL THEN
    RETURN;
  END IF;
  UPDATE tenancy.public_tokens p SET expires_at = v_last + interval '7 days'
    FROM public.bookings b
   WHERE b.sub_account_id = t.sub_account_id AND b.account_id = t.account_id AND b.id IN (p_booking, v_visit) AND b.public_token IS NOT NULL
     AND p.sub_account_id = t.sub_account_id AND p.account_id = t.account_id AND p.kind = 'calendars.booking'
     AND p.token_sha256 = tenancy.public_token_sha256(b.public_token)
     AND p.expires_at > now() AND p.expires_at IS DISTINCT FROM v_last + interval '7 days';
END
$$;
REVOKE ALL ON FUNCTION calendars_booking_link_lasts(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION calendars_booking_link_lasts(uuid) TO mados_app;

WITH last_ends AS (
  SELECT w.sub_account_id, w.account_id, coalesce(w.visit_id, w.id) AS visit, max(CASE WHEN w.recurrence IS NULL THEN w.end_at ELSE w.series_end_at END) AS last_end
    FROM public.bookings w
   GROUP BY w.sub_account_id, w.account_id, coalesce(w.visit_id, w.id)
)
UPDATE tenancy.public_tokens p SET expires_at = e.last_end + interval '7 days'
  FROM public.bookings b
  JOIN last_ends e ON e.sub_account_id = b.sub_account_id AND e.account_id = b.account_id AND e.visit = coalesce(b.visit_id, b.id)
 WHERE b.public_token IS NOT NULL AND e.last_end IS NOT NULL
   AND p.kind = 'calendars.booking' AND p.token_sha256 = tenancy.public_token_sha256(b.public_token)
   AND p.sub_account_id = b.sub_account_id AND p.account_id = b.account_id
   AND p.expires_at IS NOT NULL AND e.last_end + interval '7 days' > p.expires_at AND e.last_end + interval '7 days' > now();
