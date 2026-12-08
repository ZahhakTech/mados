-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE OR REPLACE FUNCTION account_set_closed(p_closed_at timestamptz) RETURNS void
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_user text;
  v_closed timestamptz;
  v_purged timestamptz;
BEGIN
  IF tenancy.account_id() IS NULL OR tenancy.sub_account_id() IS NOT NULL THEN
    RAISE EXCEPTION 'an Account is closed or reopened at its own Account scope' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT closed_at, purged_at INTO v_closed, v_purged FROM public.accounts WHERE id = tenancy.account_id() FOR UPDATE;
  IF (v_closed IS NULL) = (p_closed_at IS NULL) THEN
    RETURN;
  END IF;
  v_user := CASE
    WHEN tenancy.principal_kind() = 'user' THEN tenancy.principal_id()
    WHEN tenancy.principal_kind() IN ('connected-assistant', 'in-app-assistant', 'routine') THEN nullif(tenancy.on_behalf_of(), '')
  END;
  IF v_user IS NULL OR v_user !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' OR NOT EXISTS (
    SELECT 1 FROM public.account_user_roles r
    WHERE r.account_id = tenancy.account_id() AND r.user_id = v_user::uuid AND r.built_in = 'owner'
  ) THEN
    RAISE EXCEPTION 'only an Owner of the Account closes or reopens it' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_closed_at IS NULL AND (v_purged IS NOT NULL OR v_closed <= now() - interval '30 days') THEN
    RAISE EXCEPTION 'the Account''s close is final: it was purged, or 30 days have passed since it closed' USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE public.accounts SET closed_at = CASE WHEN p_closed_at IS NULL THEN NULL ELSE now() END WHERE id = tenancy.account_id();
END
$$;
