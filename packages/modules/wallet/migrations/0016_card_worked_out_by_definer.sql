-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE wallet.saved_card (
  sub_account_id     uuid NOT NULL,
  account_id         uuid NOT NULL,
  payment_account_id uuid NOT NULL,
  provider           text NOT NULL,
  provider_token     text NOT NULL,
  brand              text NOT NULL,
  last4              text NOT NULL CHECK (last4 ~ '^[0-9]{4}$'),
  exp_month          int NOT NULL CHECK (exp_month BETWEEN 1 AND 12),
  exp_year           int NOT NULL,
  saved_at           timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES public.sub_accounts (id, account_id)
);
ALTER TABLE wallet.saved_card ENABLE ROW LEVEL SECURITY;
ALTER TABLE wallet.saved_card FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON wallet.saved_card TO mados_migrator USING (true) WITH CHECK (true);

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('wallet.saved_card', 'dropped', 'A card saved at the old Account''s Payment account, not yet its billing card; the new Account saves its own.');
INSERT INTO secrets.plain_columns (relation, column_name, why) VALUES
  ('wallet.saved_card', 'provider_token', 'The provider''s id for a card just saved for a client, which only the provider key of the Payment account it was saved at (never stored here) can charge.');

DROP FUNCTION wallet.billing_card_set(uuid, text, uuid, text, text, text, int, int);

CREATE FUNCTION wallet.billing_card_set(p_sub_account_id uuid)
  RETURNS bigint
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_account uuid := tenancy.account_id();
  v_selling uuid;
  v_card record;
  v bigint;
BEGIN
  IF NOT wallet.may_manage(p_sub_account_id) THEN
    RAISE EXCEPTION 'only staff who may manage this Sub-account''s billing settings set its card' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT s.payment_account_id INTO v_selling
    FROM public.sub_accounts sa
    JOIN public.brand_settings s ON s.account_id = sa.account_id AND s.brand_id = sa.brand_id AND s.deleted_at IS NULL
   WHERE sa.id = p_sub_account_id AND sa.account_id = v_account;
  DELETE FROM wallet.saved_card c
   WHERE c.sub_account_id = p_sub_account_id AND c.account_id = v_account AND c.payment_account_id = v_selling
  RETURNING c.provider, c.provider_token, c.brand, c.last4, c.exp_month, c.exp_year INTO v_card;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no card was saved for this Sub-account at the Payment account its Brand sells through' USING ERRCODE = 'no_data_found';
  END IF;
  INSERT INTO wallet.billing_card (sub_account_id, account_id, provider, payment_account_id, provider_token, brand, last4, exp_month, exp_year, changed_at)
  VALUES (p_sub_account_id, v_account, v_card.provider, v_selling, v_card.provider_token, v_card.brand, v_card.last4, v_card.exp_month, v_card.exp_year, now())
  ON CONFLICT (sub_account_id, account_id) DO UPDATE
    SET provider = excluded.provider, payment_account_id = excluded.payment_account_id, provider_token = excluded.provider_token, brand = excluded.brand,
        last4 = excluded.last4, exp_month = excluded.exp_month, exp_year = excluded.exp_year, changed_at = now(), version = wallet.billing_card.version + 1
    WHERE (wallet.billing_card.provider, wallet.billing_card.payment_account_id, wallet.billing_card.provider_token)
          IS DISTINCT FROM (excluded.provider, excluded.payment_account_id, excluded.provider_token)
  RETURNING version INTO v;
  IF v IS NULL THEN
    SELECT c.version INTO v FROM wallet.billing_card c WHERE c.sub_account_id = p_sub_account_id AND c.account_id = v_account;
  END IF;
  RETURN v;
END
$$;
REVOKE ALL ON FUNCTION wallet.billing_card_set(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION wallet.billing_card_set(uuid) TO mados_app;

CREATE OR REPLACE FUNCTION wallet.offered_sub_account_settled(p_sub_account_id uuid) RETURNS boolean
  LANGUAGE sql STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT CASE
      WHEN tenancy.account_id() IS NULL OR tenancy.sub_account_id() IS NOT NULL THEN NULL
      WHEN tenancy.principal_kind() NOT IN ('user', 'connected-assistant', 'in-app-assistant', 'routine') THEN NULL
      WHEN NOT EXISTS (
        SELECT 1 FROM public.account_user_roles r
        WHERE r.account_id = tenancy.account_id() AND r.built_in = 'owner'
          AND r.user_id::text = CASE WHEN tenancy.principal_kind() = 'user' THEN tenancy.principal_id() ELSE tenancy.on_behalf_of() END
      ) THEN NULL
      WHEN NOT (p_sub_account_id = ANY (tenancy.sub_account_ids())) AND NOT EXISTS (
        SELECT 1 FROM tenancy.sub_account_moves m WHERE m.sub_account_id = p_sub_account_id AND m.to_account_id = tenancy.account_id()
      ) THEN NULL
      ELSE NOT EXISTS (
        SELECT 1 FROM wallet.balance_row b JOIN public.sub_accounts sa ON sa.id = b.sub_account_id AND sa.account_id = b.account_id
        WHERE b.sub_account_id = p_sub_account_id AND b.kind = 'sub_wallet' AND (b.available <> 0 OR b.reserved <> 0)
      )
    END
  $$;
