-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

DROP POLICY app_add ON platform_objects;
DROP POLICY app_change ON platform_objects;
DROP POLICY app_remove ON platform_objects;
CREATE POLICY app_add ON platform_objects FOR INSERT TO mados_app
  WITH CHECK (account_id = tenancy.account_id() AND (sub_account_id = ANY (tenancy.sub_account_ids()) OR (sub_account_id IS NULL AND tenancy.sub_account_id() IS NULL))
              AND kind NOT IN ('key', 'app', 'invitation'));
CREATE POLICY app_change ON platform_objects FOR UPDATE TO mados_app
  USING (account_id = tenancy.account_id() AND (sub_account_id IS NULL OR sub_account_id = ANY (tenancy.sub_account_ids())))
  WITH CHECK (account_id = tenancy.account_id() AND (sub_account_id = ANY (tenancy.sub_account_ids()) OR (sub_account_id IS NULL AND tenancy.sub_account_id() IS NULL))
              AND kind NOT IN ('key', 'app', 'invitation'));
CREATE POLICY app_remove ON platform_objects FOR DELETE TO mados_app
  USING (account_id = tenancy.account_id() AND (sub_account_id = ANY (tenancy.sub_account_ids()) OR (sub_account_id IS NULL AND tenancy.sub_account_id() IS NULL))
         AND kind NOT IN ('key', 'app', 'invitation'));

CREATE FUNCTION public.platform_invitation_put(p_id uuid, p_sub_account_id uuid, p_data jsonb, p_deleted boolean, p_remove boolean)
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
  v_role jsonb;
  v_reach jsonb;
  v_ends timestamptz := now() + interval '7 days';
  v_given timestamptz;
BEGIN
  IF t.account_id IS NULL OR p_id IS NULL THEN
    RAISE EXCEPTION 'an invitation is written inside a tenant transaction, by its id' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT permissions.caller_may('users', 'manage-settings') THEN
    RAISE EXCEPTION 'only a caller whose Role may manage Users invites someone or cancels an invitation' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT * INTO v FROM public.platform_objects o WHERE o.account_id = t.account_id AND o.id = p_id FOR UPDATE;
  v_found := FOUND;
  IF v_found AND v.kind <> 'invitation' THEN
    RAISE EXCEPTION 'object % is not an invitation', p_id USING ERRCODE = 'insufficient_privilege';
  END IF;
  v_place := CASE WHEN v_found THEN v.sub_account_id ELSE p_sub_account_id END;
  IF NOT (v_place = ANY (t.sub_account_ids) OR (v_place IS NULL AND t.sub_account_id IS NULL)) THEN
    RAISE EXCEPTION 'this transaction does not reach the place of invitation %', p_id USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF v_found AND v.data ->> 'status' = 'accepted' THEN
    RAISE EXCEPTION 'this invitation was accepted, so it stays as it is' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF coalesce(p_remove, false) THEN
    DELETE FROM public.platform_objects o WHERE o.account_id = t.account_id AND o.id = p_id;
    RETURN;
  END IF;
  IF p_data IS NULL OR jsonb_typeof(p_data) <> 'object' OR coalesce(p_data ->> 'status', '') NOT IN ('waiting', 'cancelled') THEN
    RAISE EXCEPTION 'an invitation is waiting or cancelled; only its person accepts it' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF v_found THEN
    IF (p_data - 'status') IS DISTINCT FROM (v.data - 'status') THEN
      RAISE EXCEPTION 'only an invitation''s status changes; invite them again for anything else' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    RETURN QUERY
      UPDATE public.platform_objects o
         SET data = p_data, deleted_at = CASE WHEN coalesce(p_deleted, false) THEN coalesce(o.deleted_at, now()) END,
             version = o.version + 1, updated_at = now()
       WHERE o.account_id = t.account_id AND o.id = p_id
      RETURNING o.*;
    RETURN;
  END IF;
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'only a User, or an agent acting for one, invites someone' USING ERRCODE = 'insufficient_privilege';
  END IF;
  v_role := p_data -> 'role';
  IF jsonb_typeof(v_role) <> 'object' OR num_nonnulls(v_role ->> 'builtIn', v_role ->> 'roleId') <> 1 THEN
    RAISE EXCEPTION 'an invitation gives one Role' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF NOT permissions.caller_covers(v_role ->> 'builtIn', (v_role ->> 'roleId')::uuid) THEN
    RAISE EXCEPTION 'an invitation never gives a Role wider than its maker''s' USING ERRCODE = 'insufficient_privilege';
  END IF;
  v_reach := p_data -> 'reach';
  IF v_place IS NULL AND jsonb_typeof(v_reach) = 'object' THEN
    IF v_reach ? 'all' AND NOT EXISTS (SELECT 1 FROM public.users u WHERE u.account_id = t.account_id AND u.id = v_user AND u.reach = 'all') THEN
      RAISE EXCEPTION 'only a User who reaches every Sub-account invites someone who does' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF jsonb_typeof(v_reach -> 'subAccountIds') = 'array' AND EXISTS (
      SELECT 1 FROM jsonb_array_elements_text(v_reach -> 'subAccountIds') s(id) WHERE NOT (s.id = ANY (t.sub_account_ids::text[]))
    ) THEN
      RAISE EXCEPTION 'an invitation never reaches a Sub-account its maker does not' USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;
  IF coalesce(p_data ->> 'email', '') = '' OR EXISTS (SELECT 1 FROM public.users u WHERE u.account_id = t.account_id AND u.email = lower(btrim(p_data ->> 'email'))) THEN
    RAISE EXCEPTION '% is already a User of this Account', p_data ->> 'email' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  BEGIN
    v_given := (p_data ->> 'expiresAt')::timestamptz;
  EXCEPTION WHEN others THEN
    v_given := NULL;
  END;
  IF v_given IS NOT NULL AND v_given < v_ends THEN
    v_ends := v_given;
  END IF;
  RETURN QUERY
    INSERT INTO public.platform_objects AS o (account_id, id, sub_account_id, kind, user_id, data, deleted_at)
    VALUES (t.account_id, p_id, v_place, 'invitation', NULL,
            p_data || jsonb_build_object('email', lower(btrim(p_data ->> 'email')), 'expiresAt', to_char(v_ends AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
            CASE WHEN coalesce(p_deleted, false) THEN now() END)
    RETURNING o.*;
END
$$;
REVOKE ALL ON FUNCTION public.platform_invitation_put(uuid, uuid, jsonb, boolean, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.platform_invitation_put(uuid, uuid, jsonb, boolean, boolean) TO mados_app;

CREATE FUNCTION public.platform_invitation_accept(p_id uuid, p_subject text)
  RETURNS SETOF public.platform_objects
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v public.platform_objects;
  v_host text := substring(t.principal_id FROM '^host:(.+):[0-9a-f]{32}$');
  v_user uuid := gen_random_uuid();
  v_email text;
  v_role jsonb;
  v_reach jsonb;
BEGIN
  IF t.account_id IS NULL OR t.principal_kind IS DISTINCT FROM 'visitor' OR v_host IS NULL OR p_id IS NULL OR coalesce(btrim(p_subject), '') = '' THEN
    RAISE EXCEPTION 'an invitation is accepted on its Brand''s sign-in pages' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT * INTO v FROM public.platform_objects o
   WHERE o.account_id = t.account_id AND o.id = p_id AND o.kind = 'invitation' AND o.deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND OR NOT EXISTS (
    SELECT 1 FROM identity.hosts h
     WHERE h.host = v_host AND h.account_id = t.account_id AND h.brand_id::text = v.data ->> 'brandId' AND h.kind = 'app' AND h.removed_at IS NULL
  ) THEN
    RAISE EXCEPTION 'this invitation link does not work here' USING ERRCODE = 'no_data_found';
  END IF;
  IF v.data ->> 'status' IS DISTINCT FROM 'waiting' THEN
    RAISE EXCEPTION 'this invitation was %', v.data ->> 'status' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF (v.data ->> 'expiresAt')::timestamptz <= now() THEN
    RAISE EXCEPTION 'this invitation expired; ask for a new one' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  v_email := lower(btrim(v.data ->> 'email'));
  IF EXISTS (SELECT 1 FROM public.users u WHERE u.account_id = t.account_id AND u.email = v_email) THEN
    RAISE EXCEPTION '% is already a User here; sign in instead', v_email USING ERRCODE = 'invalid_parameter_value';
  END IF;
  v_role := v.data -> 'role';
  v_reach := v.data -> 'reach';
  INSERT INTO public.users (account_id, id, email, name, reach)
  VALUES (t.account_id, v_user, v_email, split_part(v_email, '@', 1),
          CASE WHEN v.sub_account_id IS NULL AND jsonb_typeof(v_reach) = 'object' AND v_reach ? 'all' THEN 'all' ELSE 'chosen' END);
  INSERT INTO identity.subjects (account_id, subject, user_id) VALUES (t.account_id, btrim(p_subject), v_user);
  IF v.sub_account_id IS NOT NULL THEN
    INSERT INTO public.user_reach (sub_account_id, account_id, user_id) VALUES (v.sub_account_id, t.account_id, v_user);
    INSERT INTO public.sub_account_user_roles (sub_account_id, account_id, user_id, built_in, role_id)
    VALUES (v.sub_account_id, t.account_id, v_user, v_role ->> 'builtIn', (v_role ->> 'roleId')::uuid);
  ELSE
    INSERT INTO public.account_user_roles (account_id, user_id, built_in, role_id)
    VALUES (t.account_id, v_user, v_role ->> 'builtIn', (v_role ->> 'roleId')::uuid);
    IF jsonb_typeof(v_reach -> 'subAccountIds') = 'array' THEN
      INSERT INTO public.user_reach (sub_account_id, account_id, user_id)
      SELECT s.id, s.account_id, v_user FROM public.sub_accounts s
       WHERE s.account_id = t.account_id AND s.deleted_at IS NULL AND (v_reach -> 'subAccountIds') ? s.id::text;
    END IF;
  END IF;
  RETURN QUERY
    UPDATE public.platform_objects o
       SET data = o.data || jsonb_build_object('status', 'accepted', 'userId', v_user), version = o.version + 1, updated_at = now()
     WHERE o.account_id = t.account_id AND o.id = p_id
    RETURNING o.*;
END
$$;
REVOKE ALL ON FUNCTION public.platform_invitation_accept(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.platform_invitation_accept(uuid, text) TO mados_app;
