-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

REVOKE INSERT, UPDATE ON wallet.auto_recharge FROM mados_app;

CREATE UNIQUE INDEX auto_recharge_one_per_wallet ON wallet.auto_recharge (account_id, coalesce(sub_account_id, '00000000-0000-0000-0000-000000000000'::uuid));

CREATE FUNCTION wallet.may_manage(p_sub_account_id uuid) RETURNS boolean
  LANGUAGE plpgsql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_user uuid;
  v_text text;
BEGIN
  v_text := CASE
    WHEN tenancy.principal_kind() = 'user' THEN tenancy.principal_id()
    WHEN tenancy.principal_kind() IN ('connected-assistant', 'in-app-assistant', 'routine') THEN nullif(tenancy.on_behalf_of(), '')
  END;
  IF tenancy.account_id() IS NULL OR v_text IS NULL OR v_text !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RETURN false;
  END IF;
  v_user := v_text::uuid;
  IF p_sub_account_id IS NULL THEN
    RETURN tenancy.sub_account_id() IS NULL
      AND EXISTS (SELECT 1 FROM public.users u WHERE u.account_id = tenancy.account_id() AND u.id = v_user AND u.reach = 'all' AND u.deactivated_at IS NULL)
      AND EXISTS (
        SELECT 1 FROM public.account_user_roles r
        WHERE r.account_id = tenancy.account_id() AND r.user_id = v_user
          AND (r.built_in IN ('owner', 'admin') OR EXISTS (
            SELECT 1 FROM public.roles x WHERE x.account_id = r.account_id AND x.id = r.role_id AND x.deleted_at IS NULL AND 'billing:manage-settings' = ANY (x.rights))));
  END IF;
  RETURN p_sub_account_id = ANY (tenancy.sub_account_ids()) AND (
    EXISTS (
      SELECT 1 FROM public.account_user_roles r
      WHERE r.account_id = tenancy.account_id() AND r.user_id = v_user
        AND (r.built_in IN ('owner', 'admin') OR EXISTS (
          SELECT 1 FROM public.roles x WHERE x.account_id = r.account_id AND x.id = r.role_id AND x.deleted_at IS NULL AND 'billing:manage-settings' = ANY (x.rights))))
    OR EXISTS (
      SELECT 1 FROM public.sub_account_user_roles r
      WHERE r.sub_account_id = p_sub_account_id AND r.account_id = tenancy.account_id() AND r.user_id = v_user
        AND (r.built_in IN ('owner', 'admin') OR EXISTS (
          SELECT 1 FROM public.roles x WHERE x.account_id = r.account_id AND x.id = r.role_id AND x.deleted_at IS NULL AND 'billing:manage-settings' = ANY (x.rights)))));
END
$$;
REVOKE ALL ON FUNCTION wallet.may_manage(uuid) FROM PUBLIC;

CREATE FUNCTION wallet.auto_recharge_lock(p_id uuid) RETURNS bigint
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v bigint;
BEGIN
  SELECT a.version INTO v FROM wallet.auto_recharge a
   WHERE a.account_id = tenancy.account_id() AND a.id = p_id
     AND (a.sub_account_id = ANY (tenancy.sub_account_ids()) OR (a.sub_account_id IS NULL AND tenancy.sub_account_id() IS NULL))
   FOR UPDATE;
  RETURN coalesce(v, 0);
END
$$;
REVOKE ALL ON FUNCTION wallet.auto_recharge_lock(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION wallet.auto_recharge_lock(uuid) TO mados_app;

CREATE FUNCTION wallet.auto_recharge_set(p_id uuid, p_sub_account_id uuid, p_on boolean, p_threshold bigint, p_amount bigint, p_monthly_limit bigint, p_currency text)
  RETURNS bigint
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v bigint;
BEGIN
  IF NOT wallet.may_manage(p_sub_account_id) THEN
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
$$;
REVOKE ALL ON FUNCTION wallet.auto_recharge_set(uuid, uuid, boolean, bigint, bigint, bigint, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION wallet.auto_recharge_set(uuid, uuid, boolean, bigint, bigint, bigint, text) TO mados_app;
