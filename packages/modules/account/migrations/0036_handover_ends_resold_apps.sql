-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION public.account_handover_accept(p_id uuid) RETURNS TABLE (handover_version bigint, app_ids uuid[])
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_me uuid := tenancy.account_id();
  v_row public.handovers%ROWTYPE;
  v_apps uuid[];
  v_version bigint;
BEGIN
  SELECT * INTO v_row FROM public.handovers WHERE account_id = v_me AND id = p_id FOR UPDATE;
  IF NOT FOUND OR v_row.status <> 'open' OR v_row.to_account_id IS DISTINCT FROM v_me THEN
    RETURN QUERY SELECT NULL::bigint, ARRAY[]::uuid[];
    RETURN;
  END IF;
  SELECT coalesce(array_agg(DISTINCT lower(substr(r.product_key, 5))::uuid), ARRAY[]::uuid[]) INTO v_apps
    FROM public.resale_subscriptions r
   WHERE r.account_id = v_row.from_account_id AND r.sub_account_id = v_row.client_id AND r.status <> 'ended'
     AND r.product_key ~* '^app:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  v_version := public.account_handover_status(p_id, 'open', 'accepted');
  RETURN QUERY SELECT v_version, CASE WHEN v_version IS NULL THEN ARRAY[]::uuid[] ELSE v_apps END;
END
$$;

REVOKE ALL ON FUNCTION public.account_handover_accept(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.account_handover_accept(uuid) TO mados_app;
