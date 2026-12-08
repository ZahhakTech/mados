-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE INDEX plan_signups_waiting_for_workspace ON public.plan_signups(account_id)
  WHERE paid_at IS NOT NULL AND sub_account_id IS NULL;

CREATE FUNCTION account_reserved_signup_count(p_account uuid) RETURNS integer
  LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
    SELECT count(*)::integer FROM public.plan_signups
     WHERE account_id = p_account AND paid_at IS NOT NULL AND sub_account_id IS NULL
$$;
REVOKE ALL ON FUNCTION account_reserved_signup_count(uuid) FROM PUBLIC;

CREATE FUNCTION account_admit_workspace(t tenancy.tenant, p_id uuid, p_brand uuid, p_name text, p_time_zone text, p_country text, p_currency text, p_new_admission boolean) RETURNS void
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
  v_room := billing.workspace_room_refusal(t.account_id, p_new_admission);
  IF v_room IS NOT NULL THEN
    IF NOT p_new_admission THEN
      RAISE EXCEPTION 'This paid sign-up is waiting for a workspace. Free a space or change the agency Plan, then retry setup.'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'paid_signup_workspace_capacity';
    END IF;
    RAISE EXCEPTION '%', v_room USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF public.account_free_client_reserved() THEN
    RAISE EXCEPTION 'Free includes the agency’s own business. Choose a paid Plan to add a client.' USING ERRCODE = 'insufficient_privilege';
  END IF;
  INSERT INTO public.sub_accounts (id, account_id, brand_id, name) VALUES (p_id, t.account_id, p_brand, p_name);
  INSERT INTO public.client_settings (sub_account_id, account_id, time_zone, country, currency, created_at) VALUES (p_id, t.account_id, p_time_zone, p_country, p_currency, now());
END
$$;
REVOKE ALL ON FUNCTION account_admit_workspace(tenancy.tenant, uuid, uuid, text, text, text, text, boolean) FROM PUBLIC;

CREATE OR REPLACE FUNCTION account_make_sub_account(t tenancy.tenant, p_id uuid, p_brand uuid, p_name text, p_time_zone text, p_country text, p_currency text) RETURNS void
  LANGUAGE sql VOLATILE SET search_path = pg_catalog, pg_temp AS $$
    SELECT public.account_admit_workspace(t, p_id, p_brand, p_name, p_time_zone, p_country, p_currency, true)
$$;

CREATE OR REPLACE FUNCTION account_create_signup_sub_account(p_signup uuid, p_id uuid) RETURNS void
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_plan uuid;
  v_name text;
  v_brand uuid;
  v_currency text;
  v_payment_account uuid;
  v_approve boolean;
  v_snapshot uuid;
  v_ok boolean := false;
BEGIN
  IF t.account_id IS NULL OR t.sub_account_id IS NOT NULL OR coalesce(current_setting('tenancy.outer', true), '') <> '' THEN
    RAISE EXCEPTION 'a sign-up''s Sub-account is made only at its Account''s scope' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT s.client_plan_id, s.business_name, p.brand_id, p.price ->> 'currency', s.payment_account_id, p.approve_signups, p.snapshot_id
    INTO v_plan, v_name, v_brand, v_currency, v_payment_account, v_approve, v_snapshot
    FROM public.plan_signups s JOIN public.client_plans p ON p.account_id = s.account_id AND p.id = s.client_plan_id
   WHERE s.account_id = t.account_id AND s.id = p_signup AND s.paid_at IS NOT NULL AND s.sub_account_id IS NULL AND p.deleted_at IS NULL
   FOR UPDATE OF s;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'sign-up % is not a paid one waiting for its Sub-account', p_signup USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF t.principal_kind = 'provider' THEN
    v_ok := NOT v_approve AND v_snapshot IS NULL AND t.principal_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' AND EXISTS (
      SELECT 1 FROM tenancy.provider_connections c
       WHERE c.account_id = t.account_id AND c.id = t.principal_id::uuid AND c.revoked_at IS NULL AND c.ref = v_payment_account::text);
  ELSIF t.principal_kind = 'workflow' THEN
    v_ok := NOT v_approve AND t.principal_id = 'client-plan:' || v_plan::text AND permissions.caller_may('clients', 'create');
  ELSE
    v_ok := v_approve AND permissions.caller_may('client-plans', 'edit') AND permissions.caller_may('clients', 'create');
  END IF;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'the caller may not make sign-up %''s Sub-account', p_signup USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM public.account_admit_workspace(t, p_id, v_brand, v_name, 'UTC', NULL, coalesce(v_currency, 'USD'), false);
  UPDATE public.plan_signups SET sub_account_id = p_id, approved_at = coalesce(approved_at, now()), version = version + 1
   WHERE account_id = t.account_id AND id = p_signup;
  PERFORM wallet.signup_card_attach(t.account_id, p_signup, p_id);
END
$$;
