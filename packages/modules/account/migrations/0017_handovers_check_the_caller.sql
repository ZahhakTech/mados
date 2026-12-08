-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION public.account_caller_owns_here() RETURNS boolean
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
  RETURN t.sub_account_id IS NOT NULL AND v_user ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' AND EXISTS (
    SELECT 1 FROM public.sub_account_user_roles r
     WHERE r.sub_account_id = t.sub_account_id AND r.account_id = t.account_id AND r.user_id = v_user::uuid AND r.built_in = 'owner'
  );
END
$$;
REVOKE ALL ON FUNCTION public.account_caller_owns_here() FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.account_handover_open(p_id uuid, p_sub_account_id uuid, p_to uuid, p_kind text, p_preview jsonb) RETURNS boolean
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_from uuid := tenancy.account_id();
  v_here uuid := tenancy.sub_account_id();
BEGIN
  IF v_from IS NULL THEN
    RAISE EXCEPTION 'no tenant' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT ((p_kind = 'offer' AND v_here IS NULL AND tenancy.caller_is_account_owner())
          OR (p_kind = 'request' AND v_here = p_sub_account_id AND public.account_caller_owns_here())) THEN
    RAISE EXCEPTION 'only an Owner of the Account offers a Sub-account, and only its own Owner asks to move it from inside it' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_to = v_from OR NOT EXISTS (SELECT 1 FROM public.accounts WHERE id = p_to) THEN
    RETURN false;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.sub_accounts WHERE id = p_sub_account_id AND account_id = v_from) THEN
    RAISE EXCEPTION 'Sub-account % is not in this Account', p_sub_account_id USING ERRCODE = 'insufficient_privilege';
  END IF;
  INSERT INTO public.handovers (account_id, id, client_id, from_account_id, to_account_id, kind, status, preview)
    VALUES (v_from, p_id, p_sub_account_id, v_from, p_to, p_kind, 'open', p_preview),
           (p_to, p_id, p_sub_account_id, v_from, p_to, p_kind, 'open', p_preview);
  INSERT INTO public.activity_log (account_id, sub_account_id, id, principal_kind, principal_id, action, action_class, reason)
    VALUES (p_to, NULL, gen_random_uuid(), 'system', 'handover', 'handovers.start', 'irreversible',
            CASE WHEN p_kind = 'offer' THEN 'Another Account offered a Sub-account to this Account' ELSE 'A Sub-account asked to move to this Account' END);
  RETURN true;
END
$$;

CREATE OR REPLACE FUNCTION public.account_handover_status(p_id uuid, p_from_status text, p_to_status text) RETURNS bigint
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_me uuid := tenancy.account_id();
  v_row public.handovers%ROWTYPE;
  v_version bigint;
BEGIN
  SELECT * INTO v_row FROM public.handovers WHERE account_id = v_me AND id = p_id FOR UPDATE;
  IF NOT FOUND OR v_row.status <> p_from_status THEN
    RETURN NULL;
  END IF;
  IF NOT (tenancy.caller_is_account_owner()
          OR (v_row.kind = 'request' AND tenancy.sub_account_id() = v_row.client_id AND public.account_caller_owns_here()
              AND p_to_status IN ('cancelled', 'open'))) THEN
    RAISE EXCEPTION 'only an Owner moves a handover on' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT (
    (v_row.status = 'open' AND p_to_status = 'cancelled')
    OR (v_row.status = 'open' AND p_to_status IN ('moving', 'accepted') AND v_row.to_account_id = v_me)
    OR (v_row.status = 'moving' AND p_to_status = 'accepted' AND v_row.to_account_id = v_me)
    OR (v_row.status = 'cancelled' AND p_to_status = 'open' AND v_row.from_account_id = v_me)
  ) THEN
    RAISE EXCEPTION 'a handover does not go from % to % for this side', v_row.status, p_to_status USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM 1 FROM public.handovers WHERE id = p_id AND account_id IN (v_row.from_account_id, v_row.to_account_id) ORDER BY account_id FOR UPDATE;
  UPDATE public.handovers SET status = p_to_status, version = version + 1
    WHERE id = p_id AND account_id IN (v_row.from_account_id, v_row.to_account_id);
  IF p_to_status = 'accepted' THEN
    UPDATE public.plan_subscriptions SET status = 'ended', cancel_at = coalesce(cancel_at, now()), version = version + 1
      WHERE account_id = v_row.from_account_id AND sub_account_id = v_row.client_id AND status <> 'ended';
    UPDATE public.resale_subscriptions SET status = 'ended', cancel_at = coalesce(cancel_at, now()), version = version + 1
      WHERE account_id = v_row.from_account_id AND sub_account_id = v_row.client_id AND status <> 'ended';
  END IF;
  SELECT version INTO v_version FROM public.handovers WHERE account_id = v_me AND id = p_id;
  RETURN v_version;
END
$$;
