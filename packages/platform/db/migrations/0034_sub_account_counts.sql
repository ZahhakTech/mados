-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION tenancy.sub_account_counts(OUT held int, OUT open int)
  LANGUAGE plpgsql STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF tenancy.account_id() IS NULL OR tenancy.sub_account_id() IS NOT NULL THEN
    RAISE EXCEPTION 'Sub-account counts are read at Account scope' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT count(*)::int, (count(*) FILTER (WHERE s.deleted_at IS NULL AND s.paused_at IS NULL))::int
    INTO held, open
    FROM public.sub_accounts s WHERE s.account_id = tenancy.account_id();
END
$$;
REVOKE ALL ON FUNCTION tenancy.sub_account_counts() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tenancy.sub_account_counts() TO mados_app;
