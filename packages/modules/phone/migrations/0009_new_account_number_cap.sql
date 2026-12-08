-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION phone.number_cap() RETURNS TABLE (cap integer, held integer, lifts_at timestamptz)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
  DECLARE
    v_account uuid := tenancy.account_id();
    v_made timestamptz;
  BEGIN
    IF NOT permissions.caller_may('phone', 'manage-settings') THEN
      RAISE EXCEPTION 'only a User whose Role may manage phone settings buys a number' USING ERRCODE = 'insufficient_privilege';
    END IF;
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('phone.number-cap:' || v_account::text, 0));
    SELECT a.created_at INTO v_made FROM public.accounts a WHERE a.id = v_account;
    IF v_made IS NULL OR v_made + interval '30 days' <= pg_catalog.now() THEN
      RETURN;
    END IF;
    RETURN QUERY
      SELECT 10,
             (SELECT pg_catalog.count(*)::integer FROM phone.objects o
               WHERE o.account_id = v_account AND o.kind = 'number' AND o.deleted_at IS NULL
                 AND o.data ->> 'status' = 'active' AND o.data ->> 'source' = 'bought'),
             v_made + interval '30 days';
  END
  $$;
REVOKE ALL ON FUNCTION phone.number_cap() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION phone.number_cap() TO mados_app;
