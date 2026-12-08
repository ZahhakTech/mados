-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE OR REPLACE FUNCTION consent_draft_business(p_sub_account uuid)
  RETURNS boolean
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_account uuid := tenancy.account_id();
BEGIN
  IF v_account IS NULL THEN
    RAISE EXCEPTION 'a Sending business is made inside a tenant transaction' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF EXISTS (SELECT 1 FROM public.sending_businesses b WHERE b.account_id = v_account AND b.id = p_sub_account) THEN
    RETURN true;
  END IF;
  IF NOT coalesce(p_sub_account = ANY (tenancy.sub_account_ids()), false) THEN
    RAISE EXCEPTION 'a draft Sending business is made only for a Sub-account this transaction reaches' USING ERRCODE = 'insufficient_privilege';
  END IF;
  INSERT INTO public.sending_businesses (account_id, id, home_sub_account_id, name)
    SELECT s.account_id, s.id, s.id, s.name FROM public.sub_accounts s WHERE s.account_id = v_account AND s.id = p_sub_account
    ON CONFLICT DO NOTHING;
  RETURN EXISTS (SELECT 1 FROM public.sending_businesses b WHERE b.account_id = v_account AND b.id = p_sub_account);
END
$$;
