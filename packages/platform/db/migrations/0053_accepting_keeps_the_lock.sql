-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE tenancy.sub_account_moves ADD COLUMN asked boolean NOT NULL DEFAULT false;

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
  INSERT INTO tenancy.sub_account_moves (sub_account_id, account_id, to_account_id, asked)
    VALUES (p_sub_account_id, v_account, p_to_account_id, v_here IS NOT NULL)
    ON CONFLICT (sub_account_id, account_id) DO UPDATE SET to_account_id = EXCLUDED.to_account_id, asked = EXCLUDED.asked, offered_at = now();
END
$$;

CREATE OR REPLACE FUNCTION tenancy.move_accept(p_sub_account_id uuid, p_brand_id uuid, p_action text, p_entry_id uuid)
  RETURNS uuid
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_missing text;
  v_room text;
  v_from uuid;
  v_asked boolean;
  v_locked boolean;
BEGIN
  IF NOT tenancy.caller_is_account_owner() THEN
    RAISE EXCEPTION 'only an Owner of the receiving Account accepts Sub-account %', p_sub_account_id USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT string_agg(t, ', ' ORDER BY t) INTO v_missing FROM tenancy.tables_without_move_rule() t;
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'A Sub-account cannot move yet: no move rule says what happens to the rows of %', v_missing
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT m.account_id, m.asked INTO v_from, v_asked FROM tenancy.sub_account_moves m
    WHERE m.sub_account_id = p_sub_account_id AND m.to_account_id = tenancy.account_id();
  IF FOUND AND v_asked AND to_regclass('public.account_state') IS NOT NULL THEN
    EXECUTE 'SELECT handovers_locked FROM public.account_state WHERE account_id = $1 FOR SHARE' INTO v_locked USING v_from;
    IF coalesce(v_locked, false) THEN
      RAISE EXCEPTION 'the Account that Sub-account % asked to leave locked handovers, so the move is its to offer', p_sub_account_id
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;
  IF to_regprocedure('billing.room_refusal(uuid)') IS NOT NULL
     AND EXISTS (SELECT 1 FROM public.sub_accounts s WHERE s.id = p_sub_account_id AND s.paused_at IS NULL AND s.deleted_at IS NULL) THEN
    EXECUTE 'SELECT billing.room_refusal($1)' INTO v_room USING tenancy.account_id();
    IF v_room IS NOT NULL THEN
      RAISE EXCEPTION '%', v_room USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;
  RETURN tenancy.move_accept_rows(p_sub_account_id, p_brand_id, p_action, p_entry_id);
END
$$;
