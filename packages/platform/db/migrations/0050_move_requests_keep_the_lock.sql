-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE OR REPLACE FUNCTION tenancy.move_offer(p_sub_account_id uuid, p_to_account_id uuid) RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_account uuid := tenancy.account_id();
  v_here uuid := tenancy.sub_account_id();
  v_user text := CASE WHEN tenancy.principal_kind() = 'user' THEN tenancy.principal_id() ELSE tenancy.on_behalf_of() END;
  v_locked boolean := false;
BEGIN
  IF v_account IS NULL OR NOT (p_sub_account_id = ANY (tenancy.sub_account_ids())) THEN
    RAISE EXCEPTION 'Sub-account % is offered by its Account, at Account scope, or asked for by its own Owner', p_sub_account_id USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF tenancy.principal_kind() NOT IN ('user', 'connected-assistant', 'in-app-assistant', 'routine') THEN
    RAISE EXCEPTION 'only a User, or an agent acting for one, offers a Sub-account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF v_here IS NULL AND NOT tenancy.caller_is_account_owner() THEN
    RAISE EXCEPTION 'only an Owner of the Account offers Sub-account % to another Account', p_sub_account_id USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF v_here IS NOT NULL AND to_regclass('public.account_state') IS NOT NULL THEN
    EXECUTE 'SELECT coalesce((SELECT handovers_locked FROM public.account_state WHERE account_id = $1), false)' INTO v_locked USING v_account;
    IF v_locked THEN
      RAISE EXCEPTION 'the Account locked handovers, so moving Sub-account % is its to offer', p_sub_account_id USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;
  IF v_here IS NOT NULL AND NOT (v_here = p_sub_account_id AND v_user IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.sub_account_user_roles r
    WHERE r.account_id = v_account AND r.sub_account_id = v_here AND r.user_id::text = v_user AND r.built_in = 'owner'
  )) THEN
    RAISE EXCEPTION 'only the Owner of Sub-account % asks to move it from inside it', p_sub_account_id USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_to_account_id IS NULL OR p_to_account_id = v_account OR NOT EXISTS (SELECT 1 FROM public.accounts WHERE id = p_to_account_id) THEN
    RAISE EXCEPTION 'there is no other Account %', p_to_account_id USING ERRCODE = 'invalid_parameter_value';
  END IF;
  INSERT INTO tenancy.sub_account_moves (sub_account_id, account_id, to_account_id)
    VALUES (p_sub_account_id, v_account, p_to_account_id)
    ON CONFLICT (sub_account_id, account_id) DO UPDATE SET to_account_id = EXCLUDED.to_account_id, offered_at = now();
END
$$;
