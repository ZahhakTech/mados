-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE OR REPLACE FUNCTION public.conversations_text_volume(p_new_days integer, p_days integer)
  RETURNS TABLE (account_made timestamptz, first_day date, today date, counts integer[], per_day integer[])
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
  DECLARE
    t tenancy.tenant := tenancy.current();
    v_account uuid := t.account_id;
    v_made timestamptz;
    v_today date := (pg_catalog.now() AT TIME ZONE 'UTC')::date;
    v_days integer := LEAST(GREATEST(COALESCE(p_days, 1), 1), 31);
  BEGIN
    IF NOT (t.principal_kind IN ('system', 'provider', 'live-ai-agent')
            OR permissions.caller_may_tool('conversations.send') OR permissions.caller_may_tool('conversations.texting-volume.get')) THEN
      RETURN;
    END IF;
    SELECT a.created_at INTO v_made FROM public.accounts a WHERE a.id = v_account;
    IF v_made IS NULL OR v_made + pg_catalog.make_interval(days => LEAST(GREATEST(COALESCE(p_new_days, 0), 0), 90)) <= pg_catalog.now() THEN
      RETURN;
    END IF;
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('conversations.text-volume:' || v_account::text, 0));
    RETURN QUERY
      WITH texts AS (
        SELECT (d.due_at AT TIME ZONE 'UTC')::date AS day
          FROM public.message_dispatches d
          JOIN public.messages m ON m.sub_account_id = d.sub_account_id AND m.account_id = d.account_id AND m.id = d.message_id
          JOIN public.channel_accounts c ON c.sub_account_id = m.sub_account_id AND c.account_id = m.account_id AND c.id = m.channel_account_id
         WHERE d.account_id = v_account AND m.direction = 'outbound' AND m.channel IN ('sms', 'mms') AND NOT c.own_account
           AND d.state NOT IN ('refused', 'cancelled', 'blocked')
      )
      SELECT v_made,
             (SELECT pg_catalog.min(x.day) FROM texts x),
             v_today,
             ARRAY(SELECT (SELECT pg_catalog.count(*)::integer FROM texts x WHERE x.day = v_today + g.i) FROM pg_catalog.generate_series(0, v_days - 1) AS g(i) ORDER BY g.i),
             (SELECT r.per_day FROM public.conversations_text_ramps r WHERE r.account_id = v_account);
  END
  $$;
