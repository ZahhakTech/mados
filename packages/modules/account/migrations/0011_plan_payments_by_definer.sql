-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

REVOKE INSERT ON plan_payments FROM mados_app;

CREATE FUNCTION account_record_plan_payment(p_subscription uuid, p_provider text, p_event text, p_kind text, p_payment text, p_amount bigint, p_currency text)
  RETURNS uuid
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_sub uuid;
  v_payment_account uuid;
  v_id uuid;
BEGIN
  IF t.account_id IS NULL OR t.principal_kind IS DISTINCT FROM 'provider' OR t.principal_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RAISE EXCEPTION 'a Client plan payment is recorded only from the payment provider''s signed event' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT s.sub_account_id, s.payment_account_id INTO v_sub, v_payment_account
    FROM public.plan_subscriptions s WHERE s.account_id = t.account_id AND s.id = p_subscription;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Client plan subscription % is not in this Account', p_subscription USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM tenancy.provider_connections c
     WHERE c.account_id = t.account_id AND c.id = t.principal_id::uuid AND c.revoked_at IS NULL
       AND c.provider = p_provider AND c.ref = v_payment_account::text
  ) THEN
    RAISE EXCEPTION 'this event was not signed for the subscription''s Payment account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  INSERT INTO public.plan_payments (sub_account_id, account_id, id, subscription_id, provider, event_id, kind, provider_payment_id, amount_micros, currency)
  VALUES (v_sub, t.account_id, gen_random_uuid(), p_subscription, p_provider, p_event, p_kind, p_payment, p_amount, p_currency)
  ON CONFLICT (account_id, provider, event_id) DO NOTHING
  RETURNING id INTO v_id;
  RETURN v_id;
END
$$;
REVOKE ALL ON FUNCTION account_record_plan_payment(uuid, text, text, text, text, bigint, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION account_record_plan_payment(uuid, text, text, text, text, bigint, text) TO mados_app;
