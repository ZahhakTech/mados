-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION tenancy.account_rows_policies(p_table regclass, p_read text, p_place boolean) RETURNS void
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_write text := CASE WHEN p_place
    THEN 'account_id = tenancy.account_id() AND (sub_account_id = ANY (tenancy.sub_account_ids()) OR (sub_account_id IS NULL AND tenancy.sub_account_id() IS NULL))'
    ELSE 'account_id = tenancy.account_id() AND tenancy.sub_account_id() IS NULL' END;
  v_policy name;
BEGIN
  FOR v_policy IN SELECT polname FROM pg_policy WHERE polrelid = p_table AND 'mados_app'::regrole::oid = ANY (polroles) LOOP
    EXECUTE format('DROP POLICY %I ON %s', v_policy, p_table);
  END LOOP;
  EXECUTE format('CREATE POLICY app_read ON %s FOR SELECT TO mados_app USING (%s)', p_table, p_read);
  EXECUTE format('CREATE POLICY app_add ON %s FOR INSERT TO mados_app WITH CHECK (%s)', p_table, v_write);
  EXECUTE format('CREATE POLICY app_change ON %s FOR UPDATE TO mados_app USING (%s) WITH CHECK (%s)', p_table, CASE WHEN p_place THEN v_write ELSE p_read END, v_write);
  EXECUTE format('CREATE POLICY app_remove ON %s FOR DELETE TO mados_app USING (%s)', p_table, v_write);
END
$$;
REVOKE ALL ON FUNCTION tenancy.account_rows_policies(regclass, text, boolean) FROM PUBLIC;

SELECT tenancy.account_rows_policies('public.brands', 'account_id = tenancy.account_id()', false);
SELECT tenancy.account_rows_policies('public.users', 'account_id = tenancy.account_id()', false);
