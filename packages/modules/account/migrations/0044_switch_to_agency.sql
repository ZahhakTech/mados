-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION account_switch_to_agency() RETURNS boolean
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_account uuid := tenancy.account_id();
BEGIN
  IF v_account IS NULL OR tenancy.sub_account_id() IS NOT NULL OR NOT permissions.caller_may_tool('accounts.agency.switch') THEN
    RAISE EXCEPTION 'only the Account switches itself to an agency' USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE public.accounts SET kind = 'agency' WHERE id = v_account AND kind = 'single-business';
  RETURN FOUND;
END
$$;
REVOKE ALL ON FUNCTION account_switch_to_agency() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION account_switch_to_agency() TO mados_app;
