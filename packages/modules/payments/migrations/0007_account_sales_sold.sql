-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE payments.account_sales RENAME COLUMN seller_account_id TO counterparty_account_id;
ALTER TABLE payments.account_sales ADD COLUMN direction text NOT NULL DEFAULT 'bought' CHECK (direction IN ('bought', 'sold'));
ALTER TABLE payments.account_sales DROP CONSTRAINT account_sales_account_id_reference_key;
ALTER TABLE payments.account_sales ADD CONSTRAINT account_sales_once UNIQUE (account_id, counterparty_account_id, direction, reference);

CREATE FUNCTION payments.account_sale_sold(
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
BEGIN
  IF v_buyer IS NULL OR v_kind IN ('provider', 'visitor', 'system') OR v_buyer = p_seller THEN
    RAISE EXCEPTION 'an Account sale is kept inside a buyer''s tenant transaction, by a person or an agent' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM payments.accounts a
     WHERE a.account_id = p_seller AND a.id = p_payment_account_id AND a.sub_account_id IS NULL AND a.deleted_at IS NULL AND a.status = 'ready'
  ) THEN
    RAISE EXCEPTION 'the payment was not taken on the seller''s own Payment account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  INSERT INTO payments.account_sales (account_id, id, counterparty_account_id, direction, amount, currency, description, reference, payment_account_id, provider_payment_id, status)
  VALUES (p_seller, p_id, v_buyer, 'sold', p_amount, p_currency, p_description, p_reference, p_payment_account_id, p_provider_payment_id, p_status)
  ON CONFLICT ON CONSTRAINT account_sales_once DO NOTHING;
END
$$;
REVOKE ALL ON FUNCTION payments.account_sale_sold(uuid, uuid, bigint, text, text, text, uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION payments.account_sale_sold(uuid, uuid, bigint, text, text, text, uuid, text, text) TO mados_app;
