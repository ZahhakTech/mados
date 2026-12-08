-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE OR REPLACE FUNCTION tenancy.app_access_put(p_app_id uuid, p_whole_account boolean, p_sub_account_ids uuid[], p_revoked boolean)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_tenant tenancy.tenant := tenancy.current();
  v_account uuid := v_tenant.account_id;
  v_user_text text;
  v_user uuid;
  v_whole boolean := coalesce(p_whole_account, false);
  v_has_row boolean;
  v_row_whole boolean;
  v_row_subs uuid[];
  v_row_place uuid;
  v_has_object boolean;
  v_object_kind text;
  v_object_place uuid;
  v_object_data jsonb;
  v_master boolean;
  v_maker text;
  v_reach text;
  v_held_whole boolean;
  v_held_subs uuid[];
  v_place uuid;
  v_may boolean;
BEGIN
  IF v_account IS NULL THEN
    RAISE EXCEPTION 'an App''s reach is recorded only inside a tenant transaction' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_app_id IS NULL THEN
    RAISE EXCEPTION 'an App''s reach needs its id' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF v_tenant.principal_kind = 'system' THEN
    IF (p_revoked AND v_tenant.sub_account_id IS NOT NULL) IS NOT TRUE THEN
      RAISE EXCEPTION 'the platform''s own job only revokes an App of its own Sub-account' USING ERRCODE = 'insufficient_privilege';
    END IF;
    SELECT o.sub_account_id INTO v_object_place
      FROM public.platform_objects o WHERE o.account_id = v_account AND o.id = p_app_id AND o.kind = 'app';
    IF NOT FOUND OR (v_object_place = v_tenant.sub_account_id) IS NOT TRUE
       OR EXISTS (SELECT 1 FROM tenancy.app_access a WHERE a.account_id = v_account AND a.app_id = p_app_id
                    AND (a.sub_account_id = v_tenant.sub_account_id) IS NOT TRUE) THEN
      RAISE EXCEPTION 'the platform''s own job only revokes an App made in its own Sub-account' USING ERRCODE = 'insufficient_privilege';
    END IF;
    INSERT INTO tenancy.app_access AS a (account_id, app_id, whole_account, sub_account_ids, revoked_at, sub_account_id)
      VALUES (v_account, p_app_id, false, '{}', now(), v_object_place)
      ON CONFLICT (account_id, app_id) DO UPDATE SET revoked_at = coalesce(a.revoked_at, now());
    RETURN;
  END IF;
  v_user_text := CASE
    WHEN v_tenant.principal_kind = 'user' AND v_tenant.on_behalf_of IS NULL THEN v_tenant.principal_id
    WHEN v_tenant.principal_kind IN ('connected-assistant', 'in-app-assistant', 'routine') THEN v_tenant.on_behalf_of
  END;
  IF v_user_text IS NULL OR v_user_text !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RAISE EXCEPTION 'only a User, or an agent acting for one, changes a key''s or App''s reach' USING ERRCODE = 'insufficient_privilege';
  END IF;
  v_user := v_user_text::uuid;
  SELECT u.reach INTO v_reach FROM public.users u WHERE u.account_id = v_account AND u.id = v_user AND u.deactivated_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'User % is not an active User of this Account', v_user USING ERRCODE = 'insufficient_privilege';
  END IF;

  SELECT a.whole_account, a.sub_account_ids, a.sub_account_id INTO v_row_whole, v_row_subs, v_row_place
    FROM tenancy.app_access a WHERE a.account_id = v_account AND a.app_id = p_app_id FOR UPDATE;
  v_has_row := FOUND;
  SELECT o.kind, o.sub_account_id, o.data INTO v_object_kind, v_object_place, v_object_data
    FROM public.platform_objects o WHERE o.account_id = v_account AND o.id = p_app_id AND o.kind IN ('key', 'app');
  v_has_object := FOUND;

  IF v_has_row OR v_has_object THEN
    v_master := CASE WHEN v_has_object THEN v_object_kind = 'key' AND v_object_data ->> 'kind' = 'master' ELSE v_row_whole END;
    IF v_master THEN
      IF v_reach <> 'all' OR NOT EXISTS (
        SELECT 1 FROM public.account_user_roles r WHERE r.account_id = v_account AND r.user_id = v_user AND r.built_in = 'owner'
      ) THEN
        RAISE EXCEPTION 'only an Owner who reaches every Sub-account changes the Account''s master key' USING ERRCODE = 'insufficient_privilege';
      END IF;
    ELSE
      v_maker := CASE v_object_kind WHEN 'key' THEN v_object_data ->> 'createdBy' WHEN 'app' THEN v_object_data ->> 'installedBy' END;
      IF v_maker IS DISTINCT FROM v_user::text THEN
        IF v_has_row THEN
          v_held_whole := v_row_whole;
          v_held_subs := v_row_subs;
        ELSE
          v_held_whole := jsonb_typeof(v_object_data -> 'subAccountIds') IS DISTINCT FROM 'array';
          v_held_subs := CASE WHEN v_held_whole THEN '{}'::uuid[] ELSE ARRAY(SELECT s::uuid FROM jsonb_array_elements_text(v_object_data -> 'subAccountIds') s) END;
        END IF;
        IF NOT (v_reach = 'all' OR (NOT v_held_whole AND v_reach = 'chosen' AND NOT EXISTS (
          SELECT 1 FROM unnest(v_held_subs) s
          WHERE NOT EXISTS (SELECT 1 FROM public.user_reach r WHERE r.account_id = v_account AND r.user_id = v_user AND r.sub_account_id = s)
        ))) THEN
          RAISE EXCEPTION 'this key or App reaches Sub-accounts you do not reach' USING ERRCODE = 'insufficient_privilege';
        END IF;
        v_may := CASE v_object_kind
                   WHEN 'key' THEN permissions.caller_may_tool('keys.revoke')
                   WHEN 'app' THEN permissions.caller_may_tool('apps.uninstall')
                   ELSE permissions.caller_may_tool('keys.revoke') OR permissions.caller_may_tool('apps.uninstall')
                 END;
        IF NOT v_may THEN
          RAISE EXCEPTION 'only its maker, or a User whose Role may manage keys and Apps, changes this key''s or App''s reach' USING ERRCODE = 'insufficient_privilege';
        END IF;
      END IF;
    END IF;
  END IF;

  v_place := CASE
    WHEN v_has_object THEN v_object_place
    WHEN v_has_row THEN v_row_place
    WHEN v_whole THEN NULL
    ELSE v_tenant.sub_account_id
  END;

  IF p_revoked THEN
    INSERT INTO tenancy.app_access AS a (account_id, app_id, whole_account, sub_account_ids, revoked_at, sub_account_id)
      VALUES (v_account, p_app_id, false, '{}', now(), v_place)
      ON CONFLICT (account_id, app_id) DO UPDATE SET revoked_at = coalesce(a.revoked_at, now());
    RETURN;
  END IF;
  IF v_whole THEN
    IF v_reach <> 'all' THEN
      RAISE EXCEPTION 'only a User who reaches every Sub-account gives a key or App the whole Account' USING ERRCODE = 'insufficient_privilege';
    END IF;
  ELSIF p_sub_account_ids IS NULL OR array_position(p_sub_account_ids, NULL) IS NOT NULL
        OR NOT (p_sub_account_ids <@ v_tenant.sub_account_ids) THEN
    RAISE EXCEPTION 'the key or App names a Sub-account outside this transaction''s scope' USING ERRCODE = 'insufficient_privilege';
  END IF;
  INSERT INTO tenancy.app_access AS a (account_id, app_id, whole_account, sub_account_ids, sub_account_id)
    VALUES (v_account, p_app_id, v_whole, CASE WHEN v_whole THEN '{}'::uuid[] ELSE p_sub_account_ids END, v_place)
    ON CONFLICT (account_id, app_id) DO UPDATE
      SET whole_account = excluded.whole_account, sub_account_ids = excluded.sub_account_ids, sub_account_id = excluded.sub_account_id;
END
$function$;
