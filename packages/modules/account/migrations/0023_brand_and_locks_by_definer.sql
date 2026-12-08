-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

REVOKE UPDATE (brand_id) ON public.sub_accounts FROM mados_app;
REVOKE UPDATE (locked) ON public.client_settings FROM mados_app;
REVOKE INSERT ON public.client_settings FROM mados_app;
GRANT INSERT (sub_account_id, account_id) ON public.client_settings TO mados_app;

CREATE FUNCTION public.account_set_client_brand(p_sub_account_id uuid, p_brand_id uuid) RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_brand uuid;
BEGIN
  IF t.account_id IS NULL OR p_sub_account_id IS NULL OR p_brand_id IS NULL THEN
    RAISE EXCEPTION 'a Sub-account''s Brand is set inside a tenant transaction, naming both' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT s.brand_id INTO v_brand FROM public.sub_accounts s
   WHERE s.account_id = t.account_id AND s.id = p_sub_account_id AND s.id = ANY (t.sub_account_ids) FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Sub-account % is not in this transaction''s reach', p_sub_account_id USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF v_brand = p_brand_id THEN
    RETURN;
  END IF;
  IF t.sub_account_id IS NOT NULL THEN
    RAISE EXCEPTION 'only the Account chooses a Sub-account''s Brand' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT permissions.caller_may('clients', 'edit') THEN
    RAISE EXCEPTION 'only a caller whose Role may edit Sub-accounts moves one into another Brand' USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE public.sub_accounts SET brand_id = p_brand_id WHERE account_id = t.account_id AND id = p_sub_account_id;
END
$$;
REVOKE ALL ON FUNCTION public.account_set_client_brand(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.account_set_client_brand(uuid, uuid) TO mados_app;

CREATE FUNCTION public.account_set_client_locked(p_sub_account_id uuid, p_locked text[]) RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_locked text[];
  v_wanted text[] := ARRAY(SELECT DISTINCT x FROM unnest(coalesce(p_locked, '{}'::text[])) x ORDER BY 1);
BEGIN
  IF t.account_id IS NULL OR p_sub_account_id IS NULL THEN
    RAISE EXCEPTION 'a Sub-account''s locked settings are set inside a tenant transaction' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.sub_accounts s WHERE s.account_id = t.account_id AND s.id = p_sub_account_id AND s.id = ANY (t.sub_account_ids)) THEN
    RAISE EXCEPTION 'Sub-account % is not in this transaction''s reach', p_sub_account_id USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT c.locked INTO v_locked FROM public.client_settings c WHERE c.sub_account_id = p_sub_account_id AND c.account_id = t.account_id FOR UPDATE;
  IF ARRAY(SELECT DISTINCT x FROM unnest(coalesce(v_locked, '{}'::text[])) x ORDER BY 1) = v_wanted THEN
    RETURN;
  END IF;
  IF t.sub_account_id IS NOT NULL THEN
    RAISE EXCEPTION 'only the Account locks or unlocks a Sub-account''s settings' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT permissions.caller_may('clients', 'manage-settings') THEN
    RAISE EXCEPTION 'only a caller whose Role may manage Sub-accounts'' settings locks them' USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE public.client_settings SET locked = v_wanted WHERE sub_account_id = p_sub_account_id AND account_id = t.account_id;
END
$$;
REVOKE ALL ON FUNCTION public.account_set_client_locked(uuid, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.account_set_client_locked(uuid, text[]) TO mados_app;
