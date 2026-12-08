-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION tenancy.refresh_statistics(p_tables text[]) RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_table text;
BEGIN
  IF tenancy.account_id() IS NULL THEN
    RAISE EXCEPTION 'refresh_statistics needs a tenant' USING ERRCODE = 'insufficient_privilege';
  END IF;
  FOREACH v_table IN ARRAY coalesce(p_tables, '{}') LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = v_table AND c.relkind = 'r' AND c.relrowsecurity AND c.relforcerowsecurity
    ) THEN
      RAISE EXCEPTION 'not a tenant table: %', v_table USING ERRCODE = 'insufficient_privilege';
    END IF;
    EXECUTE format('ANALYZE public.%I', v_table);
  END LOOP;
END
$$;
REVOKE ALL ON FUNCTION tenancy.refresh_statistics(text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tenancy.refresh_statistics(text[]) TO mados_app;
