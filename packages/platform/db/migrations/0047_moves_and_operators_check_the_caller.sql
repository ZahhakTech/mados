-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION tenancy.caller_is_account_owner() RETURNS boolean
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
  RETURN t.account_id IS NOT NULL AND v_user ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' AND EXISTS (
    SELECT 1 FROM public.account_user_roles r JOIN public.users u ON u.account_id = r.account_id AND u.id = r.user_id
     WHERE r.account_id = t.account_id AND r.user_id = v_user::uuid AND r.built_in = 'owner' AND u.deactivated_at IS NULL
  );
END
$$;
REVOKE ALL ON FUNCTION tenancy.caller_is_account_owner() FROM PUBLIC;

CREATE OR REPLACE FUNCTION tenancy.move_offer(p_sub_account_id uuid, p_to_account_id uuid) RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_account uuid := tenancy.account_id();
  v_here uuid := tenancy.sub_account_id();
  v_user text := CASE WHEN tenancy.principal_kind() = 'user' THEN tenancy.principal_id() ELSE tenancy.on_behalf_of() END;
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

CREATE OR REPLACE FUNCTION tenancy.move_accept(p_sub_account_id uuid, p_brand_id uuid, p_action text, p_entry_id uuid)
  RETURNS uuid
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_missing text;
BEGIN
  IF NOT tenancy.caller_is_account_owner() THEN
    RAISE EXCEPTION 'only an Owner of the receiving Account accepts Sub-account %', p_sub_account_id USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT string_agg(t, ', ' ORDER BY t) INTO v_missing FROM tenancy.tables_without_move_rule() t;
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'A Sub-account cannot move yet: no move rule says what happens to the rows of %', v_missing
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN tenancy.move_accept_rows(p_sub_account_id, p_brand_id, p_action, p_entry_id);
END
$$;

CREATE OR REPLACE FUNCTION tenancy.operator_access_put(p_id uuid, p_operator_id text, p_sub_account_ids uuid[], p_expires_at timestamptz, p_revoked boolean)
  RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_account uuid := tenancy.account_id();
  v_longest timestamptz := now() + interval '72 hours';
BEGIN
  IF v_account IS NULL OR tenancy.principal_kind() <> 'user' THEN
    RAISE EXCEPTION 'only a User decides on an Operator''s access, inside a tenant transaction' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT permissions.caller_may('operator-access', 'manage-settings') THEN
    RAISE EXCEPTION 'only a User whose Role may manage Operator access decides on it' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT (p_sub_account_ids <@ tenancy.sub_account_ids()) THEN
    RAISE EXCEPTION 'the access names a Sub-account outside this transaction''s scope' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT coalesce(p_revoked, false) AND (p_expires_at IS NULL OR p_expires_at <= now() OR p_expires_at > v_longest + interval '1 minute') THEN
    RAISE EXCEPTION 'an Operator''s access ends within 72 hours of now' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  INSERT INTO tenancy.operator_access AS o (account_id, id, operator_id, sub_account_ids, expires_at, revoked_at)
    VALUES (v_account, p_id, p_operator_id, p_sub_account_ids, least(p_expires_at, v_longest), CASE WHEN p_revoked THEN now() END)
    ON CONFLICT (account_id, id) DO UPDATE
      SET expires_at = CASE WHEN p_revoked THEN o.expires_at ELSE excluded.expires_at END,
          revoked_at = CASE WHEN p_revoked THEN coalesce(o.revoked_at, now()) END
      WHERE o.operator_id = excluded.operator_id AND o.sub_account_ids = excluded.sub_account_ids;
END
$$;
