-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE wallet.billing_card (
  sub_account_id     uuid NOT NULL,
  account_id         uuid NOT NULL,
  provider           text NOT NULL,
  payment_account_id uuid,
  provider_token     text NOT NULL,
  brand              text NOT NULL,
  last4              text NOT NULL CHECK (last4 ~ '^[0-9]{4}$'),
  exp_month          int NOT NULL CHECK (exp_month BETWEEN 1 AND 12),
  exp_year           int NOT NULL,
  version            bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  changed_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES public.sub_accounts (id, account_id)
);

ALTER TABLE wallet.billing_card ENABLE ROW LEVEL SECURITY;
ALTER TABLE wallet.billing_card FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON wallet.billing_card TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_read ON wallet.billing_card FOR SELECT TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT (sub_account_id, account_id, provider, payment_account_id, brand, last4, exp_month, exp_year, version, changed_at) ON wallet.billing_card TO mados_app;

CREATE FUNCTION wallet.billing_card_set(p_sub_account_id uuid, p_provider text, p_payment_account_id uuid, p_token text, p_brand text, p_last4 text, p_exp_month int, p_exp_year int)
  RETURNS bigint
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v bigint;
BEGIN
  IF NOT wallet.may_manage(p_sub_account_id) THEN
    RAISE EXCEPTION 'only staff who may manage this Sub-account''s billing settings set its card' USING ERRCODE = 'insufficient_privilege';
  END IF;
  INSERT INTO wallet.billing_card (sub_account_id, account_id, provider, payment_account_id, provider_token, brand, last4, exp_month, exp_year, changed_at)
  VALUES (p_sub_account_id, tenancy.account_id(), p_provider, p_payment_account_id, p_token, p_brand, p_last4, p_exp_month, p_exp_year, now())
  ON CONFLICT (sub_account_id, account_id) DO UPDATE
    SET provider = excluded.provider, payment_account_id = excluded.payment_account_id, provider_token = excluded.provider_token, brand = excluded.brand,
        last4 = excluded.last4, exp_month = excluded.exp_month, exp_year = excluded.exp_year, changed_at = now(), version = wallet.billing_card.version + 1
    WHERE (wallet.billing_card.provider, wallet.billing_card.payment_account_id, wallet.billing_card.provider_token)
          IS DISTINCT FROM (excluded.provider, excluded.payment_account_id, excluded.provider_token)
  RETURNING version INTO v;
  IF v IS NULL THEN
    SELECT c.version INTO v FROM wallet.billing_card c WHERE c.sub_account_id = p_sub_account_id AND c.account_id = tenancy.account_id();
  END IF;
  RETURN v;
END
$$;
REVOKE ALL ON FUNCTION wallet.billing_card_set(uuid, text, uuid, text, text, text, int, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION wallet.billing_card_set(uuid, text, uuid, text, text, text, int, int) TO mados_app;
