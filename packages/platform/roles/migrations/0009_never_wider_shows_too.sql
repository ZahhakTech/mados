-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION permissions.caller_shows(p_only_assigned boolean, p_hidden text[]) RETURNS boolean
  LANGUAGE plpgsql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_user uuid := permissions.caller_user();
  v_role uuid;
  v_built text;
  v_only boolean;
  v_hidden text[];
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
  IF v_built IS NOT NULL THEN
    RETURN true;
  END IF;
  SELECT x.only_assigned, x.hidden_fields INTO v_only, v_hidden FROM public.roles x
   WHERE x.account_id = t.account_id AND x.id = v_role AND x.deleted_at IS NULL;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  RETURN (NOT v_only OR coalesce(p_only_assigned, false)) AND coalesce(v_hidden, '{}') <@ coalesce(p_hidden, '{}');
END
$$;
REVOKE ALL ON FUNCTION permissions.caller_shows(boolean, text[]) FROM PUBLIC;

CREATE OR REPLACE FUNCTION permissions.caller_covers(p_built_in text, p_role uuid) RETURNS boolean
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
    WHEN p_built_in IS NULL AND p_role IS NOT NULL THEN
      (v_built IN ('owner', 'admin') OR NOT EXISTS (
        SELECT 1 FROM public.roles x, unnest(x.rights) r
         WHERE x.account_id = t.account_id AND x.id = p_role
           AND NOT permissions.role_allows(v_built, v_role, t.account_id, split_part(r, ':', 1), split_part(r, ':', 2))))
      AND EXISTS (
        SELECT 1 FROM public.roles x
         WHERE x.account_id = t.account_id AND x.id = p_role AND permissions.caller_shows(x.only_assigned, x.hidden_fields))
  END, false);
END
$$;

CREATE OR REPLACE FUNCTION public.staff_role_put(p_id uuid, p_name text, p_rights text[], p_only_assigned boolean, p_hidden_fields text[], p_deleted boolean)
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
  IF NOT coalesce(p_deleted, false)
     AND NOT permissions.caller_shows(coalesce(p_only_assigned, v.only_assigned, false), coalesce(p_hidden_fields, v.hidden_fields, '{}')) THEN
    RAISE EXCEPTION 'a Role never shows more Records or fields than the User who sets it sees' USING ERRCODE = 'insufficient_privilege';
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

CREATE OR REPLACE FUNCTION public.staff_user_remove(p_user uuid, p_removed boolean, OUT removed_at timestamptz, OUT permission_version bigint)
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
  IF coalesce(p_removed, false) AND v_at IS NULL
     AND EXISTS (SELECT 1 FROM public.account_user_roles r WHERE r.account_id = t.account_id AND r.user_id = p_user AND r.built_in = 'owner')
     AND NOT EXISTS (
       SELECT 1 FROM public.account_user_roles r JOIN public.users u ON u.account_id = r.account_id AND u.id = r.user_id
        WHERE r.account_id = t.account_id AND r.built_in = 'owner' AND u.deactivated_at IS NULL AND r.user_id <> p_user) THEN
    RAISE EXCEPTION 'Account % must keep at least one Owner', t.account_id USING ERRCODE = 'check_violation';
  END IF;
  UPDATE public.users u
     SET deactivated_at = CASE WHEN coalesce(p_removed, false) THEN coalesce(u.deactivated_at, now()) END,
         permission_version = u.permission_version + 1
   WHERE u.account_id = t.account_id AND u.id = p_user
  RETURNING u.deactivated_at, u.permission_version INTO removed_at, permission_version;
END
$$;

CREATE CONSTRAINT TRIGGER users_keep_an_owner AFTER UPDATE OF deactivated_at ON public.users
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (OLD.deactivated_at IS NULL AND NEW.deactivated_at IS NOT NULL)
  EXECUTE FUNCTION permissions.keep_an_owner();
