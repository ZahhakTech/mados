-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

DROP FUNCTION wallet.may_manage(uuid);

CREATE FUNCTION wallet.may_manage(p_sub_account_id uuid, p_tool text) RETURNS boolean
  LANGUAGE plpgsql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_user text := CASE
    WHEN t.principal_kind = 'user' AND t.on_behalf_of IS NULL THEN t.principal_id
    WHEN t.principal_kind IN ('connected-assistant', 'in-app-assistant', 'routine') THEN t.on_behalf_of
  END;
BEGIN
  IF t.account_id IS NULL OR v_user IS NULL OR v_user !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RETURN false;
  END IF;
  IF NOT permissions.caller_may_tool(p_tool) THEN
    RETURN false;
  END IF;
  IF p_sub_account_id IS NULL THEN
    RETURN t.sub_account_id IS NULL
      AND EXISTS (SELECT 1 FROM public.users u WHERE u.account_id = t.account_id AND u.id = v_user::uuid AND u.reach = 'all' AND u.deactivated_at IS NULL);
  END IF;
  RETURN p_sub_account_id = ANY (t.sub_account_ids);
END
$$;
REVOKE ALL ON FUNCTION wallet.may_manage(uuid, text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION wallet.auto_recharge_set(p_id uuid, p_sub_account_id uuid, p_on boolean, p_threshold bigint, p_amount bigint, p_monthly_limit bigint, p_currency text)
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v bigint;
BEGIN
  IF NOT wallet.may_manage(p_sub_account_id, 'wallet.auto-recharge.update') THEN
    RAISE EXCEPTION 'only staff who may manage this Wallet''s billing settings change its automatic top-up' USING ERRCODE = 'insufficient_privilege';
  END IF;
  INSERT INTO wallet.auto_recharge (account_id, id, sub_account_id, is_on, threshold, amount, monthly_limit, currency)
  VALUES (tenancy.account_id(), p_id, p_sub_account_id, p_on, p_threshold, p_amount, p_monthly_limit, p_currency)
  ON CONFLICT (account_id, id) DO UPDATE
    SET is_on = excluded.is_on, threshold = excluded.threshold, amount = excluded.amount, monthly_limit = excluded.monthly_limit,
        currency = excluded.currency, stopped_reason = NULL, stopped_for = NULL, stopped_at = NULL, version = wallet.auto_recharge.version + 1
    WHERE wallet.auto_recharge.sub_account_id IS NOT DISTINCT FROM excluded.sub_account_id
  RETURNING version INTO v;
  IF v IS NULL THEN
    RAISE EXCEPTION 'that setting belongs to another Wallet' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN v;
END
$function$;

CREATE OR REPLACE FUNCTION wallet.billing_card_set(p_sub_account_id uuid)
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_account uuid := tenancy.account_id();
  v_selling uuid;
  v_card record;
  v bigint;
BEGIN
  IF NOT wallet.may_manage(p_sub_account_id, 'wallet.billing-card.set') THEN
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
$function$;

