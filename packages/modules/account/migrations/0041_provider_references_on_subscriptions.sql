-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE plan_subscriptions
  ADD COLUMN signup_checkout_id text,
  ADD COLUMN provider_subscription_id text,
  ADD COLUMN provider_subscription_account_id uuid;
COMMENT ON COLUMN plan_subscriptions.signup_checkout_id IS
  'The paid sign-up''s checkout the subscription was made from, which the provider runs it under on the sign-up''s Payment account; NULL for one assigned by staff.';
COMMENT ON COLUMN plan_subscriptions.provider_subscription_id IS
  'The provider''s own id of the subscription it runs, as its signed event first named it on the Payment account provider_subscription_account_id.';

ALTER TABLE resale_subscriptions ADD COLUMN provider_subscription_id text;
COMMENT ON COLUMN resale_subscriptions.provider_subscription_id IS
  'The provider''s own id of the subscription it runs, as its signed event first named it.';

UPDATE plan_subscriptions p
   SET signup_checkout_id = s.checkout_id
  FROM plan_signups s
 WHERE s.account_id = p.account_id AND s.sub_account_id = p.sub_account_id
   AND p.id = (SELECT q.id FROM plan_subscriptions q WHERE q.account_id = p.account_id AND q.sub_account_id = p.sub_account_id ORDER BY q.created_at, q.id LIMIT 1);

CREATE UNIQUE INDEX plan_subscriptions_signup_checkout ON plan_subscriptions (account_id, signup_checkout_id) WHERE signup_checkout_id IS NOT NULL;
CREATE INDEX plan_subscriptions_provider_subscription ON plan_subscriptions (account_id, provider_subscription_id) WHERE provider_subscription_id IS NOT NULL;
CREATE INDEX resale_subscriptions_provider_subscription ON resale_subscriptions (account_id, provider_subscription_id) WHERE provider_subscription_id IS NOT NULL;

REVOKE INSERT, UPDATE ON plan_subscriptions FROM mados_app;
GRANT INSERT (sub_account_id, account_id, id, client_plan_id, status, price, override_price, seats, seats_at_renewal, payment_account_id, current_period_end, cancel_at, coupon, signup_checkout_id)
  ON plan_subscriptions TO mados_app;
GRANT UPDATE (client_plan_id, status, price, override_price, seats, seats_at_renewal, payment_account_id, current_period_end, cancel_at, coupon, version) ON plan_subscriptions TO mados_app;

REVOKE INSERT ON resale_subscriptions FROM mados_app;
GRANT INSERT (sub_account_id, account_id, id, product_key, status, price, checkout_id, payment_account_id) ON resale_subscriptions TO mados_app;

CREATE FUNCTION account_keep_provider_subscription(p_kind text, p_id uuid, p_provider text, p_provider_subscription text) RETURNS boolean
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_payment_account uuid;
BEGIN
  IF t.account_id IS NULL OR t.principal_kind IS DISTINCT FROM 'provider' OR t.principal_id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RAISE EXCEPTION 'a subscription''s provider id is kept only from the payment provider''s signed event' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_provider_subscription IS NULL OR p_provider_subscription = '' OR length(p_provider_subscription) > 200 THEN
    RETURN false;
  END IF;
  IF p_kind = 'plan' THEN
    SELECT s.payment_account_id INTO v_payment_account FROM public.plan_subscriptions s WHERE s.account_id = t.account_id AND s.id = p_id FOR UPDATE;
  ELSIF p_kind = 'resale' THEN
    SELECT s.payment_account_id INTO v_payment_account FROM public.resale_subscriptions s WHERE s.account_id = t.account_id AND s.id = p_id FOR UPDATE;
  ELSE
    RAISE EXCEPTION 'no subscription kind %', p_kind USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF v_payment_account IS NULL OR NOT EXISTS (
    SELECT 1 FROM tenancy.provider_connections c
     WHERE c.account_id = t.account_id AND c.id = t.principal_id::uuid AND c.revoked_at IS NULL AND c.provider = p_provider AND c.ref = v_payment_account::text
  ) THEN
    RETURN false;
  END IF;
  IF p_kind = 'plan' THEN
    UPDATE public.plan_subscriptions SET provider_subscription_id = p_provider_subscription, provider_subscription_account_id = v_payment_account
     WHERE account_id = t.account_id AND id = p_id AND (provider_subscription_id IS NULL OR provider_subscription_account_id IS DISTINCT FROM v_payment_account);
  ELSE
    UPDATE public.resale_subscriptions SET provider_subscription_id = p_provider_subscription
     WHERE account_id = t.account_id AND id = p_id AND provider_subscription_id IS NULL;
  END IF;
  RETURN FOUND;
END
$$;
REVOKE ALL ON FUNCTION account_keep_provider_subscription(text, uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION account_keep_provider_subscription(text, uuid, text, text) TO mados_app;
