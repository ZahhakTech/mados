-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE public.plan_signups ADD COLUMN capacity_refused_at timestamptz;

CREATE FUNCTION account_has_client_signup_room(p_account uuid) RETURNS boolean
  LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
    SELECT EXISTS (
      SELECT 1 FROM public.accounts a
       WHERE a.id = p_account AND a.closed_at IS NULL AND billing.room_refusal(a.id) IS NULL
         AND NOT (a.kind = 'single-business' AND EXISTS (
           SELECT 1 FROM public.sub_accounts s WHERE s.account_id = a.id AND s.purged_at IS NULL))
         AND NOT (a.kind = 'agency' AND EXISTS (
           SELECT 1 FROM billing.accounts b JOIN billing.plans p ON p.id = b.plan_id
            WHERE b.account_id = a.id AND b.status IN ('trialing', 'active', 'past_due')
              AND p.id = 'free' AND p.price_micros = 0 AND p.sub_account_limit = 1))
    )
$$;
REVOKE ALL ON FUNCTION account_has_client_signup_room(uuid) FROM PUBLIC;

CREATE FUNCTION account_signup_on_sale(p_plan uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT EXISTS (
      SELECT 1 FROM tenancy.current() t JOIN public.client_plans p ON p.account_id = t.account_id
       WHERE t.sub_account_id IS NULL AND p.id = p_plan AND p.deleted_at IS NULL
         AND (CASE WHEN t.principal_kind = 'visitor' THEN EXISTS (
           SELECT 1 FROM identity.hosts h WHERE h.account_id = t.account_id AND h.brand_id = p.brand_id
             AND h.kind = 'app' AND h.removed_at IS NULL AND h.host = substring(t.principal_id FROM '^host:(.+):[0-9a-f]{32}$'))
           ELSE permissions.caller_may_tool('client-plans.signup-page.get') OR permissions.caller_may_tool('client-plans.checkout') END)
         AND public.account_has_client_signup_room(t.account_id)
    )
$$;
REVOKE ALL ON FUNCTION account_signup_on_sale(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION account_signup_on_sale(uuid) TO mados_app;

CREATE FUNCTION account_accept_signup_payment(p_signup uuid, p_provider text, p_event text, p_payment text, p_amount bigint, p_currency text, p_card jsonb) RETURNS text
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_signup public.plan_signups%ROWTYPE;
BEGIN
  IF t.account_id IS NULL OR t.principal_kind IS DISTINCT FROM 'provider' OR t.principal_id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RAISE EXCEPTION 'a sign-up is paid only from the payment provider''s signed event' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT s.* INTO v_signup FROM public.plan_signups s WHERE s.account_id = t.account_id AND s.id = p_signup FOR UPDATE;
  IF NOT FOUND OR NOT EXISTS (
    SELECT 1 FROM tenancy.provider_connections c
     WHERE c.account_id = t.account_id AND c.id = t.principal_id::uuid AND c.revoked_at IS NULL AND c.provider = p_provider AND c.ref = v_signup.payment_account_id::text
  ) THEN
    RAISE EXCEPTION 'this event was not signed for the sign-up''s Payment account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF v_signup.paid_at IS NOT NULL THEN RETURN 'already-paid'; END IF;
  IF v_signup.capacity_refused_at IS NOT NULL THEN RETURN 'return-payment'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('billing.room:' || t.account_id::text, 0));
  IF NOT public.account_has_client_signup_room(t.account_id) THEN
    UPDATE public.plan_signups SET capacity_refused_at = now(), version = version + 1
     WHERE account_id = t.account_id AND id = p_signup;
    RETURN 'capacity-refused';
  END IF;
  UPDATE public.plan_signups
     SET paid_at = now(), paid_provider = p_provider, paid_event_id = p_event, paid_payment_id = p_payment, paid_amount_micros = p_amount, paid_currency = p_currency, version = version + 1
   WHERE account_id = t.account_id AND id = p_signup;
  PERFORM wallet.signup_card_keep(t.account_id, p_signup, p_provider, p_event, v_signup.payment_account_id, p_card);
  RETURN 'paid';
END
$$;
REVOKE ALL ON FUNCTION account_accept_signup_payment(uuid, text, text, text, bigint, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION account_accept_signup_payment(uuid, text, text, text, bigint, text, jsonb) TO mados_app;

CREATE OR REPLACE FUNCTION account_signup_paid(p_signup uuid, p_provider text, p_event text, p_payment text, p_amount bigint, p_currency text, p_card jsonb DEFAULT NULL) RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_outcome text := public.account_accept_signup_payment(p_signup, p_provider, p_event, p_payment, p_amount, p_currency, p_card);
BEGIN
  IF v_outcome IN ('capacity-refused', 'return-payment') THEN
    RAISE EXCEPTION 'the workspace is unavailable; retry payment reconciliation' USING ERRCODE = 'serialization_failure';
  END IF;
  RETURN v_outcome = 'paid';
END
$$;
