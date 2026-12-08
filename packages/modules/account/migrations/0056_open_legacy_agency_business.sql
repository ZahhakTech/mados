-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION account_free_client_reserved() RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.accounts a JOIN billing.accounts b ON b.account_id = a.id
      JOIN billing.plans p ON p.id = b.plan_id
     WHERE tenancy.sub_account_id() IS NULL AND a.id = tenancy.account_id()
       AND (tenancy.caller_is_account_owner() OR permissions.caller_may_tool('clients.create') OR (tenancy.current()).principal_kind = 'provider')
       AND a.kind = 'agency' AND a.operating_business_id IS NULL
       AND b.status IN ('active', 'trialing', 'past_due') AND p.id = 'free' AND p.price_micros = 0 AND p.sub_account_limit = 1
  )
$$;
REVOKE ALL ON FUNCTION account_free_client_reserved() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION account_free_client_reserved() TO mados_app;

CREATE FUNCTION account_open_operating_business(OUT business_id uuid, OUT made boolean) RETURNS record
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_name text;
  v_brand uuid;
BEGIN
  IF t.account_id IS NULL OR t.sub_account_id IS NOT NULL OR coalesce(current_setting('tenancy.outer', true), '') <> '' OR NOT coalesce(tenancy.caller_is_account_owner(), false) THEN
    RAISE EXCEPTION 'only an Account Owner can open the agency’s own business' USING ERRCODE = 'insufficient_privilege';
  END IF;
  made := false;
  PERFORM pg_advisory_xact_lock(hashtextextended('billing.room:' || t.account_id::text, 0));
  SELECT a.operating_business_id, a.name INTO business_id, v_name FROM public.accounts a
   WHERE a.id = t.account_id AND a.kind = 'agency' AND a.closed_at IS NULL FOR UPDATE;
  IF NOT FOUND OR business_id IS NOT NULL THEN RETURN; END IF;
  IF NOT public.account_free_client_reserved() OR EXISTS (SELECT 1 FROM public.sub_accounts s WHERE s.account_id = t.account_id) THEN RETURN; END IF;
  SELECT id INTO STRICT v_brand FROM public.brands WHERE account_id = t.account_id AND is_default;
  business_id := gen_random_uuid();
  INSERT INTO public.sub_accounts (id, account_id, brand_id, name) VALUES (business_id, t.account_id, v_brand, v_name);
  INSERT INTO public.client_settings (sub_account_id, account_id) VALUES (business_id, t.account_id);
  UPDATE public.accounts SET operating_business_id = business_id WHERE id = t.account_id;
  made := true;
END
$$;
REVOKE ALL ON FUNCTION account_open_operating_business() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION account_open_operating_business() TO mados_app;

CREATE OR REPLACE FUNCTION account_make_sub_account(t tenancy.tenant, p_id uuid, p_brand uuid, p_name text, p_time_zone text, p_country text, p_currency text) RETURNS void
  LANGUAGE plpgsql VOLATILE
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_room text;
BEGIN
  IF p_id IS NULL OR btrim(coalesce(p_name, '')) = '' OR NOT EXISTS (SELECT 1 FROM public.brands b WHERE b.account_id = t.account_id AND b.id = p_brand) THEN
    RAISE EXCEPTION 'a Sub-account needs a name and a Brand of its Account' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF EXISTS (SELECT 1 FROM public.accounts a WHERE a.id = t.account_id AND a.kind = 'single-business')
     AND EXISTS (SELECT 1 FROM public.sub_accounts s WHERE s.account_id = t.account_id AND s.purged_at IS NULL) THEN
    RAISE EXCEPTION 'the Account''s Plan holds a single business, and it has one' USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('billing.room:' || t.account_id::text, 0));
  v_room := billing.room_refusal(t.account_id);
  IF v_room IS NOT NULL THEN
    RAISE EXCEPTION '%', v_room USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF public.account_free_client_reserved() THEN
    RAISE EXCEPTION 'Free includes the agency’s own business. Choose a paid Plan to add a client.' USING ERRCODE = 'insufficient_privilege';
  END IF;
  INSERT INTO public.sub_accounts (id, account_id, brand_id, name) VALUES (p_id, t.account_id, p_brand, p_name);
  INSERT INTO public.client_settings (sub_account_id, account_id, time_zone, country, currency, created_at) VALUES (p_id, t.account_id, p_time_zone, p_country, p_currency, now());
END
$$;
