-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE OR REPLACE FUNCTION tenancy.enter(
  p_account_id uuid,
  p_sub_account_id uuid,
  p_principal_kind text,
  p_principal_id text,
  p_on_behalf_of text
) RETURNS uuid[]
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_user_text text;
  v_user_id uuid;
  v_reach text;
  v_scope uuid[];
  v_app_whole boolean;
  v_app_subs uuid[];
  v_app_revoked boolean;
BEGIN
  IF coalesce(current_setting('tenancy.account_id', true), '') <> ''
     OR coalesce(current_setting('tenancy.seal', true), '') <> '' THEN
    RAISE EXCEPTION 'this transaction already has a tenant' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_account_id IS NULL THEN
    RAISE EXCEPTION 'a tenant context needs an Account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_principal_kind IS NULL OR p_principal_kind NOT IN (
    'user', 'connected-assistant', 'in-app-assistant', 'live-ai-agent', 'routine', 'workflow-ai-step',
    'workflow', 'app', 'operator', 'import', 'member', 'visitor', 'system', 'provider'
  ) THEN
    RAISE EXCEPTION 'unknown principal kind %', p_principal_kind USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF coalesce(p_principal_id, '') = '' THEN
    RAISE EXCEPTION 'a principal needs an id' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_principal_kind = 'operator' AND p_on_behalf_of IS NOT NULL THEN
    RAISE EXCEPTION 'an Operator acts for no User' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.accounts WHERE id = p_account_id) THEN
    RAISE EXCEPTION 'Account % does not exist', p_account_id USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF p_principal_kind = 'provider' THEN
    IF p_on_behalf_of IS NOT NULL THEN
      RAISE EXCEPTION 'a provider acts for no User' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF p_principal_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' OR NOT EXISTS (
      SELECT 1 FROM tenancy.provider_connections c
      WHERE c.account_id = p_account_id AND c.id = p_principal_id::uuid AND c.revoked_at IS NULL
        AND c.sub_account_id IS NOT DISTINCT FROM p_sub_account_id
    ) THEN
      RAISE EXCEPTION 'provider connection % is not live at this scope', p_principal_id
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF p_sub_account_id IS NOT NULL THEN
      v_scope := ARRAY[p_sub_account_id];
    ELSE
      SELECT coalesce(array_agg(id ORDER BY id), '{}') INTO v_scope
        FROM public.sub_accounts WHERE account_id = p_account_id;
    END IF;
  ELSE
    v_user_text := CASE WHEN p_principal_kind = 'user' THEN p_principal_id ELSE p_on_behalf_of END;
    IF v_user_text IS NOT NULL THEN
      IF v_user_text !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        RAISE EXCEPTION 'User id % is not a UUID', v_user_text USING ERRCODE = 'insufficient_privilege';
      END IF;
      v_user_id := v_user_text::uuid;
      SELECT reach INTO v_reach FROM public.users
        WHERE account_id = p_account_id AND id = v_user_id AND deactivated_at IS NULL;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'User % is not an active User of this Account', v_user_id
          USING ERRCODE = 'insufficient_privilege';
      END IF;
    END IF;

    IF p_sub_account_id IS NOT NULL THEN
      IF NOT EXISTS (SELECT 1 FROM public.sub_accounts WHERE id = p_sub_account_id AND account_id = p_account_id) THEN
        RAISE EXCEPTION 'Sub-account % is not in this Account', p_sub_account_id
          USING ERRCODE = 'insufficient_privilege';
      END IF;
      IF v_user_id IS NOT NULL AND NOT (
        v_reach = 'all'
        OR (v_reach = 'chosen' AND EXISTS (
          SELECT 1 FROM public.user_reach
          WHERE sub_account_id = p_sub_account_id AND account_id = p_account_id AND user_id = v_user_id
        ))
      ) THEN
        RAISE EXCEPTION 'Sub-account % is outside the reach of User %', p_sub_account_id, v_user_id
          USING ERRCODE = 'insufficient_privilege';
      END IF;
      IF p_principal_kind = 'operator' AND NOT EXISTS (
        SELECT 1 FROM tenancy.operator_access o
        WHERE o.account_id = p_account_id AND o.operator_id = p_principal_id
          AND o.revoked_at IS NULL AND o.expires_at > now() AND p_sub_account_id = ANY (o.sub_account_ids)
      ) THEN
        RAISE EXCEPTION 'no live approval of this customer names Sub-account % for this Operator', p_sub_account_id
          USING ERRCODE = 'insufficient_privilege';
      END IF;
      IF p_principal_kind = 'app' THEN
        SELECT a.whole_account, a.sub_account_ids, a.revoked_at IS NOT NULL INTO v_app_whole, v_app_subs, v_app_revoked
          FROM tenancy.app_access a WHERE a.account_id = p_account_id AND a.app_id = tenancy.app_id_of(p_principal_id);
        IF NOT FOUND THEN
          RAISE EXCEPTION 'App % has no reach in this Account', p_principal_id USING ERRCODE = 'insufficient_privilege';
        END IF;
        IF v_app_revoked THEN
          RAISE EXCEPTION 'App % is revoked in this Account', p_principal_id USING ERRCODE = 'insufficient_privilege';
        END IF;
        IF (v_app_whole OR p_sub_account_id = ANY (v_app_subs)) IS NOT TRUE THEN
          RAISE EXCEPTION 'Sub-account % is outside the reach of App %', p_sub_account_id, p_principal_id
            USING ERRCODE = 'insufficient_privilege';
        END IF;
      END IF;
      v_scope := ARRAY[p_sub_account_id];
    ELSE
      IF v_user_id IS NULL THEN
        IF (p_principal_kind = 'visitor' AND p_principal_id LIKE 'host:%' OR p_principal_kind = 'system' AND p_principal_id IN ('due-events', 'account-unsubscribe'))
           AND p_on_behalf_of IS NULL THEN
          v_scope := '{}';
        ELSIF p_principal_kind = 'app' THEN
          IF NOT EXISTS (
            SELECT 1 FROM tenancy.app_access a
            WHERE a.account_id = p_account_id AND a.app_id = tenancy.app_id_of(p_principal_id)
              AND a.whole_account AND a.revoked_at IS NULL
          ) THEN
            RAISE EXCEPTION 'Account scope needs an App whose key or install covers the whole Account' USING ERRCODE = 'insufficient_privilege';
          END IF;
          SELECT coalesce(array_agg(id ORDER BY id), '{}') INTO v_scope
            FROM public.sub_accounts WHERE account_id = p_account_id;
        ELSIF p_principal_kind = 'workflow' AND p_principal_id ~* '^client-plan:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
          SELECT coalesce(array_agg(DISTINCT s.sub_account_id ORDER BY s.sub_account_id), '{}') INTO v_scope
            FROM public.plan_subscriptions s
           WHERE s.account_id = p_account_id AND s.client_plan_id = substr(p_principal_id, 13)::uuid AND s.status <> 'ended';
        ELSIF p_principal_kind = 'operator' THEN
          SELECT coalesce(array_agg(s.id ORDER BY s.id), '{}') INTO v_scope FROM public.sub_accounts s
            WHERE s.account_id = p_account_id AND EXISTS (
              SELECT 1 FROM tenancy.operator_access o
              WHERE o.account_id = p_account_id AND o.operator_id = p_principal_id
                AND o.revoked_at IS NULL AND o.expires_at > now() AND s.id = ANY (o.sub_account_ids)
            );
        ELSE
          RAISE EXCEPTION 'Account scope needs a User whose reach it covers' USING ERRCODE = 'insufficient_privilege';
        END IF;
      ELSIF v_reach = 'all' THEN
        SELECT coalesce(array_agg(id ORDER BY id), '{}') INTO v_scope
          FROM public.sub_accounts WHERE account_id = p_account_id;
      ELSIF v_reach = 'chosen' THEN
        SELECT coalesce(array_agg(sub_account_id ORDER BY sub_account_id), '{}') INTO v_scope
          FROM public.user_reach WHERE account_id = p_account_id AND user_id = v_user_id;
      ELSE
        v_scope := '{}';
      END IF;
    END IF;
  END IF;

  PERFORM set_config('tenancy.account_id', p_account_id::text, true);
  PERFORM set_config('tenancy.sub_account_id', coalesce(p_sub_account_id::text, ''), true);
  PERFORM set_config('tenancy.sub_account_ids', v_scope::text, true);
  PERFORM set_config('tenancy.principal_kind', p_principal_kind, true);
  PERFORM set_config('tenancy.principal_id', p_principal_id, true);
  PERFORM set_config('tenancy.on_behalf_of', coalesce(p_on_behalf_of, ''), true);
  PERFORM set_config('tenancy.seal', tenancy.seal(tenancy.settings()), true);
  RETURN v_scope;
END
$$;

CREATE OR REPLACE FUNCTION tenancy.enter_sub_account(p_sub_account_id uuid) RETURNS boolean
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_settings text[] := tenancy.verified();
BEGIN
  IF v_settings IS NULL OR v_settings[2] <> '' OR p_sub_account_id IS NULL
     OR (p_sub_account_id = ANY (tenancy.sub_account_ids())) IS NOT TRUE THEN
    RETURN false;
  END IF;
  IF coalesce(current_setting('tenancy.outer', true), '') <> '' THEN
    RAISE EXCEPTION 'this transaction is already in a Sub-account for a nested call' USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM set_config('tenancy.outer', array_to_json(v_settings)::text, true);
  PERFORM set_config('tenancy.outer_seal', tenancy.seal(v_settings || 'outer'::text), true);
  PERFORM set_config('tenancy.sub_account_id', p_sub_account_id::text, true);
  PERFORM set_config('tenancy.sub_account_ids', ARRAY[p_sub_account_id]::text, true);
  PERFORM set_config('tenancy.seal', tenancy.seal(tenancy.settings()), true);
  RETURN true;
END
$$;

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
  IF v_account IS NULL OR (p_sub_account_id = ANY (tenancy.sub_account_ids())) IS NOT TRUE THEN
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
