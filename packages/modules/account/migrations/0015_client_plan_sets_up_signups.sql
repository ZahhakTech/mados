-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE client_plans ADD COLUMN set_up_built_in text CHECK (set_up_built_in IN ('owner', 'admin', 'user')), ADD COLUMN set_up_role_id uuid;
REVOKE INSERT, UPDATE ON client_plans FROM mados_app;
GRANT INSERT (account_id, id, brand_id, name, price, interval, setup_fee, trial_days, per_seat, seats, contacts_limit, modules, snapshot_id, approve_signups, coupons, deleted_at, version, created_at)
  ON client_plans TO mados_app;
GRANT UPDATE (brand_id, name, price, interval, setup_fee, trial_days, per_seat, seats, contacts_limit, modules, snapshot_id, approve_signups, coupons, deleted_at, version)
  ON client_plans TO mados_app;

ALTER TABLE plan_signups ADD COLUMN set_up_at timestamptz, ADD COLUMN paid_provider text, ADD COLUMN paid_event_id text,
  ADD COLUMN paid_payment_id text, ADD COLUMN paid_amount_micros bigint, ADD COLUMN paid_currency text;
REVOKE INSERT, UPDATE ON plan_signups FROM mados_app;
GRANT INSERT (account_id, id, client_plan_id, business_name, email, coupon_code, checkout_id, payment_account_id, opened_from) ON plan_signups TO mados_app;
GRANT UPDATE (set_up_at, version) ON plan_signups TO mados_app;

CREATE FUNCTION account_plan_set_up(p_plan uuid) RETURNS void
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_user text;
  v_built text;
  v_role uuid;
BEGIN
  v_user := CASE
    WHEN t.principal_kind = 'user' AND t.on_behalf_of IS NULL THEN t.principal_id
    WHEN t.principal_kind IN ('connected-assistant', 'in-app-assistant', 'routine') THEN t.on_behalf_of
  END;
  IF t.account_id IS NULL OR v_user IS NULL OR v_user !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     OR NOT permissions.caller_may('client-plans', 'manage-settings') THEN
    RETURN;
  END IF;
  SELECT r.built_in, r.role_id INTO v_built, v_role FROM public.account_user_roles r WHERE r.account_id = t.account_id AND r.user_id = v_user::uuid;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  UPDATE public.client_plans SET set_up_built_in = v_built, set_up_role_id = v_role WHERE account_id = t.account_id AND id = p_plan;
END
$$;
REVOKE ALL ON FUNCTION account_plan_set_up(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION account_plan_set_up(uuid) TO mados_app;

CREATE FUNCTION account_signup_paid(p_signup uuid, p_provider text, p_event text, p_payment text, p_amount bigint, p_currency text) RETURNS boolean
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
  RETURN FOUND;
END
$$;
REVOKE ALL ON FUNCTION account_signup_paid(uuid, text, text, text, bigint, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION account_signup_paid(uuid, text, text, text, bigint, text) TO mados_app;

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
END
$$;

CREATE FUNCTION account_record_signup_payment(p_signup uuid) RETURNS uuid
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_id uuid;
BEGIN
  IF t.account_id IS NULL THEN
    RAISE EXCEPTION 'a payment is recorded only inside a tenant transaction' USING ERRCODE = 'insufficient_privilege';
  END IF;
  INSERT INTO public.plan_payments (sub_account_id, account_id, id, subscription_id, provider, event_id, kind, provider_payment_id, amount_micros, currency)
  SELECT s.sub_account_id, s.account_id, gen_random_uuid(), x.id, s.paid_provider, s.paid_event_id, 'paid', s.paid_payment_id, s.paid_amount_micros, s.paid_currency
    FROM public.plan_signups s
    JOIN LATERAL (
      SELECT u.id FROM public.plan_subscriptions u
       WHERE u.account_id = s.account_id AND u.sub_account_id = s.sub_account_id AND u.client_plan_id = s.client_plan_id AND u.status <> 'ended'
       ORDER BY u.created_at DESC LIMIT 1) x ON true
   WHERE s.account_id = t.account_id AND s.id = p_signup AND s.sub_account_id IS NOT NULL AND s.paid_event_id IS NOT NULL
  ON CONFLICT (account_id, provider, event_id) DO NOTHING
  RETURNING id INTO v_id;
  RETURN v_id;
END
$$;
REVOKE ALL ON FUNCTION account_record_signup_payment(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION account_record_signup_payment(uuid) TO mados_app;
