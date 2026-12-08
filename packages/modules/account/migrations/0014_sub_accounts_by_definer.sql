-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE OR REPLACE FUNCTION account_trash_sub_account(p_sub_account_id uuid, p_trash boolean) RETURNS timestamptz
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_at timestamptz;
BEGIN
  SELECT s.deleted_at INTO v_at FROM public.sub_accounts s
   WHERE s.account_id = t.account_id AND s.id = p_sub_account_id AND s.purged_at IS NULL FOR UPDATE;
  IF NOT FOUND OR p_trash IS NULL OR NOT (p_sub_account_id = ANY (t.sub_account_ids)) THEN
    RAISE EXCEPTION 'no Sub-account % in this transaction''s reach', p_sub_account_id USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (v_at IS NOT NULL) = p_trash THEN
    RETURN v_at;
  END IF;
  IF t.sub_account_id IS NOT NULL THEN
    RAISE EXCEPTION 'a Sub-account goes to the trash, or comes back, only from its Account''s scope' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT permissions.caller_may('clients', 'delete') THEN
    RAISE EXCEPTION 'the caller''s Role does not allow delete in Clients' USING ERRCODE = 'insufficient_privilege';
  END IF;
  v_at := CASE WHEN p_trash THEN now() END;
  UPDATE public.sub_accounts SET deleted_at = v_at WHERE account_id = t.account_id AND id = p_sub_account_id;
  UPDATE public.client_settings SET deleted_at = v_at WHERE account_id = t.account_id AND sub_account_id = p_sub_account_id;
  RETURN v_at;
END
$$;

CREATE FUNCTION account_create_sub_account(p_id uuid, p_brand uuid, p_name text, p_time_zone text, p_country text, p_currency text) RETURNS void
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_user text;
BEGIN
  IF t.account_id IS NULL OR t.sub_account_id IS NOT NULL OR coalesce(current_setting('tenancy.outer', true), '') <> '' THEN
    RAISE EXCEPTION 'a Sub-account is made only at its Account''s scope' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT permissions.caller_may('clients', 'create') THEN
    RAISE EXCEPTION 'the caller''s Role does not allow create in Clients' USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM public.account_make_sub_account(t, p_id, p_brand, p_name, p_time_zone, p_country, p_currency);
  v_user := CASE
    WHEN t.principal_kind = 'user' AND t.on_behalf_of IS NULL THEN t.principal_id
    WHEN t.principal_kind IN ('connected-assistant', 'in-app-assistant', 'routine') THEN t.on_behalf_of
  END;
  IF v_user ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    INSERT INTO public.user_reach (sub_account_id, account_id, user_id)
    SELECT p_id, t.account_id, u.id FROM public.users u WHERE u.account_id = t.account_id AND u.id = v_user::uuid AND u.reach = 'chosen';
  END IF;
END
$$;
REVOKE ALL ON FUNCTION account_create_sub_account(uuid, uuid, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION account_create_sub_account(uuid, uuid, text, text, text, text) TO mados_app;

CREATE FUNCTION account_create_signup_sub_account(p_signup uuid, p_id uuid) RETURNS void
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_name text;
  v_brand uuid;
  v_currency text;
  v_payment_account uuid;
BEGIN
  IF t.account_id IS NULL OR t.sub_account_id IS NOT NULL OR t.principal_kind IS DISTINCT FROM 'provider'
     OR t.principal_id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RAISE EXCEPTION 'a sign-up''s Sub-account is made only from the payment provider''s signed event' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT s.business_name, p.brand_id, p.price ->> 'currency', s.payment_account_id INTO v_name, v_brand, v_currency, v_payment_account
    FROM public.plan_signups s JOIN public.client_plans p ON p.account_id = s.account_id AND p.id = s.client_plan_id
   WHERE s.account_id = t.account_id AND s.id = p_signup AND s.paid_at IS NOT NULL AND s.sub_account_id IS NULL
     AND p.deleted_at IS NULL AND NOT p.approve_signups
   FOR UPDATE OF s;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'sign-up % is not a paid one waiting for its Sub-account', p_signup USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM tenancy.provider_connections c
     WHERE c.account_id = t.account_id AND c.id = t.principal_id::uuid AND c.revoked_at IS NULL AND c.ref = v_payment_account::text
  ) THEN
    RAISE EXCEPTION 'this event was not signed for the sign-up''s Payment account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM public.account_make_sub_account(t, p_id, v_brand, v_name, 'UTC', NULL, coalesce(v_currency, 'USD'));
  UPDATE public.plan_signups SET sub_account_id = p_id, approved_at = coalesce(approved_at, now()), version = version + 1
   WHERE account_id = t.account_id AND id = p_signup;
END
$$;
REVOKE ALL ON FUNCTION account_create_signup_sub_account(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION account_create_signup_sub_account(uuid, uuid) TO mados_app;

CREATE FUNCTION account_make_sub_account(t tenancy.tenant, p_id uuid, p_brand uuid, p_name text, p_time_zone text, p_country text, p_currency text) RETURNS void
  LANGUAGE plpgsql VOLATILE
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF p_id IS NULL OR btrim(coalesce(p_name, '')) = '' OR NOT EXISTS (SELECT 1 FROM public.brands b WHERE b.account_id = t.account_id AND b.id = p_brand) THEN
    RAISE EXCEPTION 'a Sub-account needs a name and a Brand of its Account' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF EXISTS (SELECT 1 FROM public.accounts a WHERE a.id = t.account_id AND a.kind = 'single-business')
     AND EXISTS (SELECT 1 FROM public.sub_accounts s WHERE s.account_id = t.account_id AND s.purged_at IS NULL) THEN
    RAISE EXCEPTION 'the Account''s Plan holds a single business, and it has one' USING ERRCODE = 'insufficient_privilege';
  END IF;
  INSERT INTO public.sub_accounts (id, account_id, brand_id, name) VALUES (p_id, t.account_id, p_brand, p_name);
  INSERT INTO public.client_settings (sub_account_id, account_id, time_zone, country, currency, created_at) VALUES (p_id, t.account_id, p_time_zone, p_country, p_currency, now());
END
$$;
REVOKE ALL ON FUNCTION account_make_sub_account(tenancy.tenant, uuid, uuid, text, text, text, text) FROM PUBLIC;
