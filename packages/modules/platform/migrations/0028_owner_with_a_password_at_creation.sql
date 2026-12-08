-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION public.platform_owner_accept(p_id uuid, p_subject text, p_name text)
  RETURNS SETOF public.platform_objects
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v public.platform_objects;
  v_user uuid := gen_random_uuid();
  v_subject text := btrim(coalesce(p_subject, ''));
  v_email text;
BEGIN
  IF t.account_id IS NULL OR p_id IS NULL OR v_subject = '' OR tenancy.created_account() IS DISTINCT FROM t.account_id
     OR NOT permissions.caller_may_tool('users.owner.invite') THEN
    RAISE EXCEPTION 'a new Account''s Owner is made only by the call that created it' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT * INTO v FROM public.platform_objects o
   WHERE o.account_id = t.account_id AND o.id = p_id AND o.kind = 'invitation' AND o.deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND OR v.sub_account_id IS NOT NULL OR v.data ->> 'status' IS DISTINCT FROM 'waiting'
     OR v.data -> 'role' IS DISTINCT FROM '{"builtIn": "owner"}'::jsonb OR v.data -> 'reach' IS DISTINCT FROM '{"all": true}'::jsonb
     OR EXISTS (SELECT 1 FROM public.users u WHERE u.account_id = t.account_id) THEN
    RAISE EXCEPTION 'only the new Account''s own Owner invitation is accepted this way' USING ERRCODE = 'insufficient_privilege';
  END IF;
  v_email := lower(btrim(v.data ->> 'email'));
  INSERT INTO public.users (account_id, id, email, name, reach)
  VALUES (t.account_id, v_user, v_email, coalesce(nullif(left(btrim(coalesce(p_name, '')), 200), ''), split_part(v_email, '@', 1)), 'all');
  INSERT INTO identity.subjects (account_id, subject, user_id) VALUES (t.account_id, v_subject, v_user);
  INSERT INTO public.account_user_roles (account_id, user_id, built_in, role_id) VALUES (t.account_id, v_user, 'owner', NULL);
  RETURN QUERY
    UPDATE public.platform_objects o
       SET data = o.data || jsonb_build_object('status', 'accepted', 'userId', v_user), version = o.version + 1, updated_at = now()
     WHERE o.account_id = t.account_id AND o.id = p_id
    RETURNING o.*;
END
$$;
REVOKE ALL ON FUNCTION public.platform_owner_accept(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.platform_owner_accept(uuid, text, text) TO mados_app;
