-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

SELECT tenancy.account_rows_policies('public.platform_notifications',
  'account_id = tenancy.account_id() AND (sub_account_id IS NULL OR sub_account_id = ANY (tenancy.sub_account_ids()))', true);
SELECT tenancy.account_rows_policies('public.platform_notification_reads',
  'account_id = tenancy.account_id() AND (sub_account_id IS NULL OR sub_account_id = ANY (tenancy.sub_account_ids()))', true);

DROP POLICY app_add ON platform_objects;
DROP POLICY app_change ON platform_objects;
DROP POLICY app_remove ON platform_objects;
CREATE POLICY app_add ON platform_objects FOR INSERT TO mados_app
  WITH CHECK (account_id = tenancy.account_id() AND (sub_account_id = ANY (tenancy.sub_account_ids()) OR (sub_account_id IS NULL AND tenancy.sub_account_id() IS NULL))
              AND kind NOT IN ('key', 'app'));
CREATE POLICY app_change ON platform_objects FOR UPDATE TO mados_app
  USING (account_id = tenancy.account_id() AND (sub_account_id IS NULL OR sub_account_id = ANY (tenancy.sub_account_ids())))
  WITH CHECK (account_id = tenancy.account_id() AND (sub_account_id = ANY (tenancy.sub_account_ids()) OR (sub_account_id IS NULL AND tenancy.sub_account_id() IS NULL))
              AND kind NOT IN ('key', 'app'));
CREATE POLICY app_remove ON platform_objects FOR DELETE TO mados_app
  USING (account_id = tenancy.account_id() AND (sub_account_id = ANY (tenancy.sub_account_ids()) OR (sub_account_id IS NULL AND tenancy.sub_account_id() IS NULL))
         AND kind NOT IN ('key', 'app'));
REVOKE UPDATE ON platform_objects FROM mados_app;
GRANT UPDATE (data, deleted_at, version, updated_at) ON platform_objects TO mados_app;

CREATE FUNCTION public.platform_user_object_put(p_id uuid, p_kind text, p_user_id uuid, p_data jsonb, p_deleted boolean, p_remove boolean)
  RETURNS SETOF public.platform_objects
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v public.platform_objects;
  v_found boolean;
  v_user uuid := permissions.caller_user();
BEGIN
  IF t.account_id IS NULL OR p_id IS NULL OR p_user_id IS NULL OR p_kind IS NULL
     OR p_kind NOT IN ('preferences', 'user-profile', 'notification-choices', 'sign-in') THEN
    RAISE EXCEPTION 'a User''s own object is written inside a tenant transaction, by its id, kind and User' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF t.sub_account_id IS NOT NULL AND v_user IS DISTINCT FROM p_user_id THEN
    IF p_kind <> 'user-profile' OR NOT permissions.caller_may('users', 'manage-settings') THEN
      RAISE EXCEPTION 'only the User changes their own % from a Sub-account', p_kind USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NOT EXISTS (
         SELECT 1 FROM public.users u
          WHERE u.account_id = t.account_id AND u.id = p_user_id
            AND (u.reach = 'all' OR EXISTS (SELECT 1 FROM public.user_reach r WHERE r.account_id = u.account_id AND r.user_id = u.id AND r.sub_account_id = t.sub_account_id)))
       OR EXISTS (SELECT 1 FROM public.account_user_roles a WHERE a.account_id = t.account_id AND a.user_id = p_user_id) THEN
      RAISE EXCEPTION 'only the Account changes the profile of its own staff, or of a User who does not work here' USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;
  SELECT * INTO v FROM public.platform_objects o WHERE o.account_id = t.account_id AND o.id = p_id FOR UPDATE;
  v_found := FOUND;
  IF v_found AND (v.kind <> p_kind OR v.sub_account_id IS NOT NULL OR v.user_id IS DISTINCT FROM p_user_id) THEN
    RAISE EXCEPTION 'object % is not the % of User %', p_id, p_kind, p_user_id USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF coalesce(p_remove, false) THEN
    DELETE FROM public.platform_objects o WHERE o.account_id = t.account_id AND o.id = p_id;
    RETURN;
  END IF;
  IF p_data IS NULL OR jsonb_typeof(p_data) <> 'object' THEN
    RAISE EXCEPTION 'a User''s own object needs its data' USING ERRCODE = 'invalid_parameter_value';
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
      VALUES (t.account_id, p_id, NULL, p_kind, p_user_id, p_data, CASE WHEN coalesce(p_deleted, false) THEN now() END)
      RETURNING o.*;
  END IF;
END
$$;
REVOKE ALL ON FUNCTION public.platform_user_object_put(uuid, text, uuid, jsonb, boolean, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.platform_user_object_put(uuid, text, uuid, jsonb, boolean, boolean) TO mados_app;
