-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE OR REPLACE FUNCTION payments.account_sale_sold(
  p_seller uuid, p_id uuid, p_amount bigint, p_currency text, p_description text, p_reference text,
  p_payment_account_id uuid, p_provider_payment_id text, p_status text)
  RETURNS void
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_kind text := tenancy.principal_kind();
  v_buyer uuid := tenancy.account_id();
  v_token text := substring(p_reference FROM '^snapshot:([^:]+):');
BEGIN
  IF v_buyer IS NULL OR v_kind IN ('provider', 'visitor', 'system') OR v_buyer = p_seller THEN
    RAISE EXCEPTION 'an Account sale is kept inside a buyer''s tenant transaction, by a person or an agent' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_status IS DISTINCT FROM 'pending' THEN
    RAISE EXCEPTION 'a buyer books a sale as pending: only the payment provider''s own event marks it paid' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF v_token IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.snapshot_share_links l
     WHERE l.account_id = p_seller AND l.token = v_token AND l.status = 'active'
       AND (l.expires_at IS NULL OR l.expires_at > now())
       AND l.price IS NOT NULL
       AND (l.price ->> 'amountMicros')::bigint = p_amount AND l.price ->> 'currency' = p_currency
  ) THEN
    RAISE EXCEPTION 'the seller sells nothing at that price under that reference' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM payments.accounts a
     WHERE a.account_id = p_seller AND a.id = p_payment_account_id AND a.sub_account_id IS NULL AND a.deleted_at IS NULL AND a.status = 'ready'
  ) THEN
    RAISE EXCEPTION 'the payment was not taken on the seller''s own Payment account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  INSERT INTO payments.account_sales (account_id, id, counterparty_account_id, direction, amount, currency, description, reference, payment_account_id, provider_payment_id, status)
  VALUES (p_seller, p_id, v_buyer, 'sold', p_amount, p_currency, p_description, p_reference, p_payment_account_id, p_provider_payment_id, 'pending')
  ON CONFLICT ON CONSTRAINT account_sales_once DO NOTHING;
END
$$;

CREATE FUNCTION payments.account_sale_paid(p_payment_account_id uuid, p_provider text, p_provider_payment_id text) RETURNS boolean
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
BEGIN
  IF t.account_id IS NULL OR t.principal_kind IS DISTINCT FROM 'provider' OR t.principal_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RAISE EXCEPTION 'a sale is marked paid only from the payment provider''s signed event' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM tenancy.provider_connections c
     JOIN payments.accounts a ON a.account_id = c.account_id AND a.id = p_payment_account_id
     WHERE c.account_id = t.account_id AND c.id = t.principal_id::uuid AND c.revoked_at IS NULL
       AND c.provider = p_provider AND c.ref = p_payment_account_id::text
       AND a.provider = p_provider AND a.sub_account_id IS NULL AND a.deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION 'this event was not signed for that Payment account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE payments.account_sales s SET status = 'paid', version = s.version + 1
   WHERE s.account_id = t.account_id AND s.direction = 'sold' AND s.payment_account_id = p_payment_account_id
     AND s.provider_payment_id = p_provider_payment_id AND s.status = 'pending';
  RETURN FOUND;
END
$$;
REVOKE ALL ON FUNCTION payments.account_sale_paid(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION payments.account_sale_paid(uuid, text, text) TO mados_app;
