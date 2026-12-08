-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

DROP FUNCTION account_signup_paid(uuid, text, text, text, bigint, text);

CREATE FUNCTION account_signup_paid(p_signup uuid, p_provider text, p_event text, p_payment text, p_amount bigint, p_currency text, p_card jsonb DEFAULT NULL) RETURNS boolean
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_payment_account uuid;
BEGIN
  IF t.account_id IS NULL OR t.principal_kind IS DISTINCT FROM 'provider' OR t.principal_id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RAISE EXCEPTION 'a sign-up is paid only from the payment provider''s signed event' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT s.payment_account_id INTO v_payment_account FROM public.plan_signups s WHERE s.account_id = t.account_id AND s.id = p_signup FOR UPDATE;
  IF NOT FOUND OR NOT EXISTS (
    SELECT 1 FROM tenancy.provider_connections c
     WHERE c.account_id = t.account_id AND c.id = t.principal_id::uuid AND c.revoked_at IS NULL AND c.provider = p_provider AND c.ref = v_payment_account::text
  ) THEN
    RAISE EXCEPTION 'this event was not signed for the sign-up''s Payment account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE public.plan_signups
     SET paid_at = now(), paid_provider = p_provider, paid_event_id = p_event, paid_payment_id = p_payment, paid_amount_micros = p_amount, paid_currency = p_currency, version = version + 1
   WHERE account_id = t.account_id AND id = p_signup AND paid_at IS NULL;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  PERFORM wallet.signup_card_keep(t.account_id, p_signup, p_provider, p_event, v_payment_account, p_card);
  RETURN true;
END
$$;
REVOKE ALL ON FUNCTION account_signup_paid(uuid, text, text, text, bigint, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION account_signup_paid(uuid, text, text, text, bigint, text, jsonb) TO mados_app;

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
  PERFORM public.account_make_sub_account(t, p_id, v_brand, v_name, 'UTC', NULL, coalesce(v_currency, 'USD'));
  UPDATE public.plan_signups SET sub_account_id = p_id, approved_at = coalesce(approved_at, now()), version = version + 1
   WHERE account_id = t.account_id AND id = p_signup;
  PERFORM wallet.signup_card_attach(t.account_id, p_signup, p_id);
END
$$;
