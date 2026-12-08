-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

DROP POLICY app_in_scope ON platform_objects;
CREATE POLICY app_read ON platform_objects FOR SELECT TO mados_app
  USING (account_id = tenancy.account_id() AND (sub_account_id IS NULL OR sub_account_id = ANY (tenancy.sub_account_ids())));
CREATE POLICY app_add ON platform_objects FOR INSERT TO mados_app
  WITH CHECK (account_id = tenancy.account_id() AND (sub_account_id IS NULL OR sub_account_id = ANY (tenancy.sub_account_ids())) AND kind NOT IN ('key', 'app'));
CREATE POLICY app_change ON platform_objects FOR UPDATE TO mados_app
  USING (account_id = tenancy.account_id() AND (sub_account_id IS NULL OR sub_account_id = ANY (tenancy.sub_account_ids())))
  WITH CHECK (account_id = tenancy.account_id() AND (sub_account_id IS NULL OR sub_account_id = ANY (tenancy.sub_account_ids())) AND kind NOT IN ('key', 'app'));
CREATE POLICY app_remove ON platform_objects FOR DELETE TO mados_app
  USING (account_id = tenancy.account_id() AND (sub_account_id IS NULL OR sub_account_id = ANY (tenancy.sub_account_ids())) AND kind NOT IN ('key', 'app'));

CREATE FUNCTION public.platform_credential_put(p_id uuid, p_kind text, p_sub_account_id uuid, p_user_id uuid, p_data jsonb, p_deleted boolean, p_remove boolean)
  RETURNS SETOF public.platform_objects
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v public.platform_objects;
  v_found boolean;
  v_place uuid;
  v_user uuid := permissions.caller_user();
  v_reach text;
  v_narrowing boolean;
  v_subs jsonb;
BEGIN
  IF t.account_id IS NULL OR p_kind IS NULL OR p_kind NOT IN ('key', 'app') OR p_id IS NULL THEN
    RAISE EXCEPTION 'a key or App is written inside a tenant transaction, by its id and kind' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT permissions.caller_may(CASE p_kind WHEN 'key' THEN 'settings' ELSE 'apps' END, 'manage-settings') THEN
    RAISE EXCEPTION 'only a caller whose Role may manage % changes one', CASE p_kind WHEN 'key' THEN 'keys' ELSE 'Apps' END USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT * INTO v FROM public.platform_objects o WHERE o.account_id = t.account_id AND o.id = p_id FOR UPDATE;
  v_found := FOUND;
  IF v_found AND v.kind <> p_kind THEN
    RAISE EXCEPTION 'object % is not a %', p_id, p_kind USING ERRCODE = 'insufficient_privilege';
  END IF;
  v_place := CASE WHEN v_found THEN v.sub_account_id ELSE p_sub_account_id END;
  IF NOT (v_place IS NULL OR v_place = ANY (t.sub_account_ids)) THEN
    RAISE EXCEPTION 'this transaction does not reach the place of % %', p_kind, p_id USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF coalesce(p_remove, false) THEN
    DELETE FROM public.platform_objects o WHERE o.account_id = t.account_id AND o.id = p_id;
    RETURN;
  END IF;
  IF p_data IS NULL OR jsonb_typeof(p_data) <> 'object' THEN
    RAISE EXCEPTION 'a key or App needs its data' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  v_narrowing := coalesce(p_deleted, false)
    OR (v_found AND (p_data - 'status') = (v.data - 'status') AND p_data ->> 'status' IN ('revoked', 'uninstalled'));
  IF NOT v_narrowing THEN
    IF v_user IS NULL THEN
      RAISE EXCEPTION 'only a User, or an agent acting for one, gives a key or App its authority' USING ERRCODE = 'insufficient_privilege';
    END IF;
    SELECT u.reach INTO v_reach FROM public.users u WHERE u.account_id = t.account_id AND u.id = v_user AND u.deactivated_at IS NULL;
    IF p_kind = 'key' AND p_data ->> 'kind' = 'master' AND NOT (tenancy.caller_is_account_owner() AND v_reach = 'all') THEN
      RAISE EXCEPTION 'only an Owner who reaches every Sub-account sets the Account''s master key' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF p_kind = 'key' AND jsonb_typeof(p_data -> 'rights') = 'object' AND EXISTS (
      SELECT 1 FROM jsonb_each(p_data -> 'rights') r(module, actions), jsonb_array_elements_text(CASE WHEN jsonb_typeof(r.actions) = 'array' THEN r.actions ELSE '[]' END) a(action)
       WHERE NOT permissions.caller_may(r.module, a.action)
    ) THEN
      RAISE EXCEPTION 'a key never holds a right its maker''s Role lacks' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF p_kind = 'key' AND jsonb_typeof(p_data -> 'sensitive') = 'array' AND jsonb_array_length(p_data -> 'sensitive') > 0
       AND NOT permissions.caller_covers('admin', NULL) THEN
      RAISE EXCEPTION 'only an Owner or Admin approves Sensitive actions for a key' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF p_kind = 'app' AND jsonb_typeof(p_data -> 'scopes') = 'array' AND EXISTS (
      SELECT 1 FROM jsonb_array_elements_text(p_data -> 'scopes') s(scope)
       WHERE CASE WHEN split_part(s.scope, '.', 1) = 'sensitive' THEN NOT permissions.caller_covers('admin', NULL)
                  ELSE NOT permissions.caller_may(split_part(s.scope, '.', 1), split_part(s.scope, '.', 2)) END
    ) THEN
      RAISE EXCEPTION 'an App never holds a scope its approver''s Role lacks' USING ERRCODE = 'insufficient_privilege';
    END IF;
    v_subs := p_data -> 'subAccountIds';
    IF (v_subs IS NULL OR jsonb_typeof(v_subs) = 'null') AND p_kind = 'key' AND p_data ->> 'kind' = 'master' THEN
      NULL;
    ELSIF v_subs IS NULL OR jsonb_typeof(v_subs) = 'null' THEN
      IF v_reach IS DISTINCT FROM 'all' THEN
        RAISE EXCEPTION 'only a User who reaches every Sub-account gives a key or App the whole Account' USING ERRCODE = 'insufficient_privilege';
      END IF;
    ELSIF v_reach IS DISTINCT FROM 'all' AND EXISTS (
      SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(v_subs) = 'array' THEN v_subs ELSE '[]' END) s(id)
       WHERE NOT EXISTS (SELECT 1 FROM public.user_reach r WHERE r.account_id = t.account_id AND r.user_id = v_user AND r.sub_account_id::text = s.id)
    ) THEN
      RAISE EXCEPTION 'a key or App never reaches a Sub-account its maker does not' USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;
  IF v_found THEN
    RETURN QUERY
      UPDATE public.platform_objects o
         SET data = p_data, deleted_at = CASE WHEN coalesce(p_deleted, false) THEN coalesce(o.deleted_at, now()) END,
             version = o.version + 1, updated_at = now()
       WHERE o.account_id = t.account_id AND o.id = p_id
      RETURNING o.*;
  ELSE
    RETURN QUERY
      INSERT INTO public.platform_objects AS o (account_id, id, sub_account_id, kind, user_id, data, deleted_at)
      VALUES (t.account_id, p_id, p_sub_account_id, p_kind, p_user_id, p_data, CASE WHEN coalesce(p_deleted, false) THEN now() END)
      RETURNING o.*;
  END IF;
END
$$;
REVOKE ALL ON FUNCTION public.platform_credential_put(uuid, text, uuid, uuid, jsonb, boolean, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.platform_credential_put(uuid, text, uuid, uuid, jsonb, boolean, boolean) TO mados_app;
