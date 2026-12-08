-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION permissions.caller_user() RETURNS uuid
  LANGUAGE plpgsql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v text;
BEGIN
  v := CASE
    WHEN t.principal_kind = 'user' AND t.on_behalf_of IS NULL THEN t.principal_id
    WHEN t.principal_kind IN ('connected-assistant', 'in-app-assistant', 'routine') THEN t.on_behalf_of
  END;
  IF v IS NULL OR v !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RETURN NULL;
  END IF;
  RETURN v::uuid;
END
$$;
REVOKE ALL ON FUNCTION permissions.caller_user() FROM PUBLIC;

CREATE FUNCTION permissions.caller_covers(p_built_in text, p_role uuid) RETURNS boolean
  LANGUAGE plpgsql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_user uuid := permissions.caller_user();
  v_built text;
  v_role uuid;
BEGIN
  IF v_user IS NULL THEN
    RETURN false;
  END IF;
  IF t.sub_account_id IS NOT NULL THEN
    SELECT r.built_in, r.role_id INTO v_built, v_role FROM public.sub_account_user_roles r
     WHERE r.sub_account_id = t.sub_account_id AND r.account_id = t.account_id AND r.user_id = v_user;
  END IF;
  IF t.sub_account_id IS NULL OR NOT FOUND THEN
    SELECT r.built_in, r.role_id INTO v_built, v_role FROM public.account_user_roles r
     WHERE r.account_id = t.account_id AND r.user_id = v_user;
    IF NOT FOUND THEN
      RETURN false;
    END IF;
  END IF;
  RETURN coalesce(CASE
    WHEN p_built_in = 'owner' THEN v_built = 'owner'
    WHEN p_built_in = 'admin' THEN v_built IN ('owner', 'admin')
    WHEN p_built_in = 'user' THEN v_built IN ('owner', 'admin', 'user')
    WHEN p_built_in IS NULL AND p_role IS NOT NULL THEN v_built IN ('owner', 'admin') OR NOT EXISTS (
      SELECT 1 FROM public.roles x, unnest(x.rights) r
       WHERE x.account_id = t.account_id AND x.id = p_role
         AND NOT permissions.role_allows(v_built, v_role, t.account_id, split_part(r, ':', 1), split_part(r, ':', 2)))
  END, false);
END
$$;
REVOKE ALL ON FUNCTION permissions.caller_covers(text, uuid) FROM PUBLIC;

CREATE FUNCTION permissions.caller_covers_user(p_user uuid, p_sub_account_id uuid) RETURNS boolean
  LANGUAGE sql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT NOT EXISTS (
      SELECT 1 FROM public.account_user_roles r
       WHERE r.account_id = (tenancy.current()).account_id AND r.user_id = p_user AND NOT permissions.caller_covers(r.built_in, r.role_id)
      UNION ALL
      SELECT 1 FROM public.sub_account_user_roles r
       WHERE p_sub_account_id IS NOT NULL AND r.sub_account_id = p_sub_account_id AND r.account_id = (tenancy.current()).account_id
         AND r.user_id = p_user AND NOT permissions.caller_covers(r.built_in, r.role_id)
    )
  $$;
REVOKE ALL ON FUNCTION permissions.caller_covers_user(uuid, uuid) FROM PUBLIC;

CREATE FUNCTION permissions.caller_in_place(p_sub_account_id uuid) RETURNS boolean
  LANGUAGE sql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT CASE
      WHEN t.sub_account_id IS NOT NULL THEN p_sub_account_id IS NOT DISTINCT FROM t.sub_account_id
      ELSE p_sub_account_id IS NULL OR p_sub_account_id = ANY (t.sub_account_ids)
    END
    FROM (SELECT (tenancy.current()).*) t
  $$;
REVOKE ALL ON FUNCTION permissions.caller_in_place(uuid) FROM PUBLIC;

CREATE FUNCTION public.staff_role_put(p_id uuid, p_name text, p_rights text[], p_only_assigned boolean, p_hidden_fields text[], p_deleted boolean)
  RETURNS SETOF public.roles
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v public.roles;
  v_found boolean;
  v_rights text[];
  v_action text;
BEGIN
  IF p_id IS NULL THEN
    RAISE EXCEPTION 'a Role needs its id' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT * INTO v FROM public.roles x WHERE x.account_id = t.account_id AND x.id = p_id FOR UPDATE;
  v_found := FOUND;
  v_action := CASE WHEN NOT v_found THEN 'create' WHEN coalesce(p_deleted, false) THEN 'delete' ELSE 'edit' END;
  IF t.account_id IS NULL OR permissions.caller_user() IS NULL
     OR NOT (permissions.caller_may('roles', v_action) OR permissions.caller_may('roles', 'manage-settings')) THEN
    RAISE EXCEPTION 'only a User whose Role may % Roles does this', v_action USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF v_found AND NOT permissions.caller_in_place(v.sub_account_id) THEN
    RAISE EXCEPTION 'Role % belongs to a place this transaction does not act in', p_id USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT v_found AND coalesce(p_deleted, false) THEN
    RAISE EXCEPTION 'Role % does not exist', p_id USING ERRCODE = 'no_data_found';
  END IF;
  v_rights := coalesce(p_rights, v.rights, '{}');
  IF NOT coalesce(p_deleted, false) AND EXISTS (
    SELECT 1 FROM unnest(v_rights) r WHERE NOT permissions.caller_may(split_part(r, ':', 1), split_part(r, ':', 2))
  ) THEN
    RAISE EXCEPTION 'a Role never allows more than the User who sets it may do' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF v_found THEN
    RETURN QUERY
      UPDATE public.roles x
         SET name = coalesce(p_name, x.name),
             rights = v_rights,
             only_assigned = coalesce(p_only_assigned, x.only_assigned),
             hidden_fields = coalesce(p_hidden_fields, x.hidden_fields),
             deleted_at = CASE WHEN coalesce(p_deleted, false) THEN coalesce(x.deleted_at, now()) END
       WHERE x.account_id = t.account_id AND x.id = p_id
      RETURNING x.*;
  ELSE
    RETURN QUERY
      INSERT INTO public.roles AS x (account_id, id, sub_account_id, name, rights, only_assigned, hidden_fields)
      VALUES (t.account_id, p_id, t.sub_account_id, p_name, v_rights, coalesce(p_only_assigned, false), coalesce(p_hidden_fields, '{}'))
      RETURNING x.*;
  END IF;
END
$$;
REVOKE ALL ON FUNCTION public.staff_role_put(uuid, text, text[], boolean, text[], boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.staff_role_put(uuid, text, text[], boolean, text[], boolean) TO mados_app;

CREATE FUNCTION public.staff_role_lock(p_id uuid) RETURNS bigint
  LANGUAGE sql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT x.version FROM public.roles x WHERE x.account_id = (tenancy.current()).account_id AND x.id = p_id FOR UPDATE
  $$;
REVOKE ALL ON FUNCTION public.staff_role_lock(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.staff_role_lock(uuid) TO mados_app;

CREATE FUNCTION public.staff_assignment_set(p_user uuid, p_sub_account_id uuid, p_built_in text, p_role uuid, p_remove boolean)
  RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
BEGIN
  IF t.account_id IS NULL OR permissions.caller_user() IS NULL
     OR NOT (permissions.caller_may('users', 'edit') OR permissions.caller_may('users', 'manage-settings')) THEN
    RAISE EXCEPTION 'only a User whose Role may manage Users changes a Role they hold' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT permissions.caller_in_place(p_sub_account_id) THEN
    RAISE EXCEPTION 'this transaction does not act in that place' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.users u WHERE u.account_id = t.account_id AND u.id = p_user) THEN
    RAISE EXCEPTION 'User % is not a User of this Account', p_user USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF NOT permissions.caller_covers_user(p_user, p_sub_account_id) THEN
    RAISE EXCEPTION 'you cannot change the Role of someone whose Role is wider than yours' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF coalesce(p_remove, false) THEN
    IF p_sub_account_id IS NULL THEN
      DELETE FROM public.account_user_roles WHERE account_id = t.account_id AND user_id = p_user;
    ELSE
      DELETE FROM public.sub_account_user_roles WHERE sub_account_id = p_sub_account_id AND account_id = t.account_id AND user_id = p_user;
    END IF;
    RETURN;
  END IF;
  IF NOT permissions.caller_covers(p_built_in, p_role) THEN
    RAISE EXCEPTION 'you cannot give a Role wider than your own' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_sub_account_id IS NULL THEN
    INSERT INTO public.account_user_roles (account_id, user_id, built_in, role_id) VALUES (t.account_id, p_user, p_built_in, p_role)
      ON CONFLICT (account_id, user_id) DO UPDATE SET built_in = EXCLUDED.built_in, role_id = EXCLUDED.role_id, assigned_at = now();
  ELSE
    INSERT INTO public.sub_account_user_roles (sub_account_id, account_id, user_id, built_in, role_id) VALUES (p_sub_account_id, t.account_id, p_user, p_built_in, p_role)
      ON CONFLICT (sub_account_id, account_id, user_id) DO UPDATE SET built_in = EXCLUDED.built_in, role_id = EXCLUDED.role_id, assigned_at = now();
  END IF;
END
$$;
REVOKE ALL ON FUNCTION public.staff_assignment_set(uuid, uuid, text, uuid, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.staff_assignment_set(uuid, uuid, text, uuid, boolean) TO mados_app;

CREATE FUNCTION permissions.caller_manages_user(p_user uuid) RETURNS void
  LANGUAGE plpgsql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_reach text;
BEGIN
  IF t.account_id IS NULL OR permissions.caller_user() IS NULL OR NOT permissions.caller_may('users', 'manage-settings') THEN
    RAISE EXCEPTION 'only a User whose Role may manage Users changes one' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT u.reach INTO v_reach FROM public.users u WHERE u.account_id = t.account_id AND u.id = p_user;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'User % is not a User of this Account', p_user USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF t.sub_account_id IS NOT NULL AND (
    EXISTS (SELECT 1 FROM public.account_user_roles r WHERE r.account_id = t.account_id AND r.user_id = p_user)
    OR NOT (v_reach = 'all' OR (v_reach = 'chosen' AND EXISTS (
      SELECT 1 FROM public.user_reach r WHERE r.sub_account_id = t.sub_account_id AND r.account_id = t.account_id AND r.user_id = p_user)))
  ) THEN
    RAISE EXCEPTION 'only the Account changes its own staff, and a Sub-account only its own' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT permissions.caller_covers_user(p_user, t.sub_account_id) THEN
    RAISE EXCEPTION 'you cannot change someone whose Role is wider than yours' USING ERRCODE = 'insufficient_privilege';
  END IF;
END
$$;
REVOKE ALL ON FUNCTION permissions.caller_manages_user(uuid) FROM PUBLIC;

CREATE FUNCTION public.staff_user_remove(p_user uuid, p_removed boolean, OUT removed_at timestamptz, OUT permission_version bigint)
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_at timestamptz;
BEGIN
  PERFORM permissions.caller_manages_user(p_user);
  SELECT u.deactivated_at INTO v_at FROM public.users u WHERE u.account_id = t.account_id AND u.id = p_user FOR UPDATE;
  IF NOT coalesce(p_removed, false) AND v_at IS NOT NULL AND v_at < now() - interval '30 days' THEN
    RAISE EXCEPTION 'User % was removed more than 30 days ago and cannot be restored', p_user USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE public.users u
     SET deactivated_at = CASE WHEN coalesce(p_removed, false) THEN coalesce(u.deactivated_at, now()) END,
         permission_version = u.permission_version + 1
   WHERE u.account_id = t.account_id AND u.id = p_user
  RETURNING u.deactivated_at, u.permission_version INTO removed_at, permission_version;
END
$$;
REVOKE ALL ON FUNCTION public.staff_user_remove(uuid, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.staff_user_remove(uuid, boolean) TO mados_app;

CREATE FUNCTION public.staff_user_reach(p_user uuid, p_reach text, p_sub_account_ids uuid[]) RETURNS bigint
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_caller uuid := permissions.caller_user();
  v_caller_reach text;
  v_reach text;
  v_subs uuid[] := CASE WHEN p_reach = 'chosen' THEN ARRAY(SELECT DISTINCT s FROM unnest(coalesce(p_sub_account_ids, '{}')) s WHERE s IS NOT NULL) ELSE '{}' END;
  v_version bigint;
BEGIN
  IF t.sub_account_id IS NOT NULL THEN
    RAISE EXCEPTION 'only the Account changes a User''s reach' USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM permissions.caller_manages_user(p_user);
  IF p_reach IS NULL OR p_reach NOT IN ('all', 'chosen', 'none') THEN
    RAISE EXCEPTION 'a reach is all, chosen or none' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF EXISTS (SELECT 1 FROM unnest(v_subs) s WHERE NOT EXISTS (SELECT 1 FROM public.sub_accounts x WHERE x.account_id = t.account_id AND x.id = s)) THEN
    RAISE EXCEPTION 'the reach names a Sub-account of another Account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT u.reach INTO v_caller_reach FROM public.users u WHERE u.account_id = t.account_id AND u.id = v_caller;
  SELECT u.reach INTO v_reach FROM public.users u WHERE u.account_id = t.account_id AND u.id = p_user FOR UPDATE;
  IF v_caller_reach IS DISTINCT FROM 'all' AND (
    (p_reach = 'all' AND v_reach IS DISTINCT FROM 'all')
    OR EXISTS (
      SELECT 1 FROM unnest(v_subs) s
       WHERE NOT (v_reach = 'all' OR EXISTS (SELECT 1 FROM public.user_reach r WHERE r.account_id = t.account_id AND r.user_id = p_user AND r.sub_account_id = s))
         AND NOT EXISTS (SELECT 1 FROM public.user_reach r WHERE r.account_id = t.account_id AND r.user_id = v_caller AND r.sub_account_id = s))
  ) THEN
    RAISE EXCEPTION 'you cannot give a reach wider than your own' USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE public.users u SET reach = p_reach WHERE u.account_id = t.account_id AND u.id = p_user;
  DELETE FROM public.user_reach r WHERE r.account_id = t.account_id AND r.user_id = p_user AND NOT (r.sub_account_id = ANY (v_subs));
  INSERT INTO public.user_reach (sub_account_id, account_id, user_id) SELECT s, t.account_id, p_user FROM unnest(v_subs) s ON CONFLICT DO NOTHING;
  UPDATE public.users u SET permission_version = u.permission_version + 1 WHERE u.account_id = t.account_id AND u.id = p_user
  RETURNING u.permission_version INTO v_version;
  RETURN v_version;
END
$$;
REVOKE ALL ON FUNCTION public.staff_user_reach(uuid, text, uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.staff_user_reach(uuid, text, uuid[]) TO mados_app;

REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.roles FROM mados_app;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.account_user_roles FROM mados_app;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.sub_account_user_roles FROM mados_app;
