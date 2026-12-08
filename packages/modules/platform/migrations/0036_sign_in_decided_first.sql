-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION public.platform_invitation_check(p_id uuid, p_secret text)
  RETURNS SETOF public.platform_objects
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v public.platform_objects;
  v_host text := substring(t.principal_id FROM '^host:(.+):[0-9a-f]{32}$');
  v_email text;
BEGIN
  IF t.account_id IS NULL OR t.principal_kind IS DISTINCT FROM 'visitor' OR v_host IS NULL OR p_id IS NULL THEN
    RAISE EXCEPTION 'an invitation is accepted on its Brand''s sign-in pages' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT * INTO v FROM public.platform_objects o
   WHERE o.account_id = t.account_id AND o.id = p_id AND o.kind = 'invitation' AND o.deleted_at IS NULL;
  IF NOT FOUND OR coalesce(p_secret, '') = '' OR v.data ->> 'linkHash' IS NULL
     OR encode(sha256(convert_to(p_secret, 'UTF8')), 'hex') IS DISTINCT FROM v.data ->> 'linkHash'
     OR NOT EXISTS (
       SELECT 1 FROM identity.hosts h
        WHERE h.host = v_host AND h.account_id = t.account_id AND h.brand_id::text = v.data ->> 'brandId' AND h.kind = 'app' AND h.removed_at IS NULL
     ) THEN
    RAISE EXCEPTION 'this invitation link does not work here' USING ERRCODE = 'no_data_found';
  END IF;
  v_email := lower(btrim(v.data ->> 'email'));
  PERFORM pg_advisory_xact_lock(hashtextextended('sign-in:' || t.account_id::text || '::' || v_email, 0));
  SELECT * INTO v FROM public.platform_objects o
   WHERE o.account_id = t.account_id AND o.id = p_id AND o.kind = 'invitation' AND o.deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'this invitation link does not work here' USING ERRCODE = 'no_data_found';
  END IF;
  IF v.data ->> 'status' IS DISTINCT FROM 'waiting' THEN
    RAISE EXCEPTION 'this invitation was %', v.data ->> 'status' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF (v.data ->> 'expiresAt')::timestamptz <= now() THEN
    RAISE EXCEPTION 'this invitation expired; ask for a new one' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF EXISTS (SELECT 1 FROM public.users u WHERE u.account_id = t.account_id AND u.email = v_email) THEN
    RAISE EXCEPTION '% is already a User here; sign in instead', v_email USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN NEXT v;
END
$$;
REVOKE ALL ON FUNCTION public.platform_invitation_check(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.platform_invitation_check(uuid, text) TO mados_app;

CREATE OR REPLACE FUNCTION public.platform_invitation_accept(p_id uuid, p_secret text, p_subject text)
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
  v_subject text := btrim(p_subject);
  v_email text;
  v_role jsonb;
  v_reach jsonb;
  v_seats integer;
  v_used integer;
BEGIN
  IF t.account_id IS NULL OR t.principal_kind IS DISTINCT FROM 'visitor' OR v_host IS NULL OR p_id IS NULL OR coalesce(v_subject, '') = '' THEN
    RAISE EXCEPTION 'an invitation is accepted on its Brand''s sign-in pages' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT * INTO v FROM public.platform_objects o
   WHERE o.account_id = t.account_id AND o.id = p_id AND o.kind = 'invitation' AND o.deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND OR coalesce(p_secret, '') = '' OR v.data ->> 'linkHash' IS NULL
     OR encode(sha256(convert_to(p_secret, 'UTF8')), 'hex') IS DISTINCT FROM v.data ->> 'linkHash'
     OR NOT EXISTS (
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
  PERFORM pg_advisory_xact_lock(hashtextextended('sign-in:' || t.account_id::text || '::' || v_email, 0));
  IF EXISTS (SELECT 1 FROM public.users u WHERE u.account_id = t.account_id AND u.email = v_email) THEN
    RAISE EXCEPTION '% is already a User here; sign in instead', v_email USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF EXISTS (SELECT 1 FROM identity.subjects s WHERE s.account_id = t.account_id AND s.subject = v_subject) THEN
    RAISE EXCEPTION 'this sign-in already belongs to a User here; sign in instead' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF v.sub_account_id IS NOT NULL THEN
    PERFORM 1 FROM public.plan_subscriptions s
     WHERE s.account_id = t.account_id AND s.sub_account_id = v.sub_account_id AND s.status <> 'ended' FOR UPDATE;
    SELECT p.seats, p.users INTO v_seats, v_used FROM public.account_plan_seats(t.account_id, v.sub_account_id) p;
    IF v_seats IS NOT NULL AND v_used >= v_seats THEN
      RAISE EXCEPTION 'every seat of this plan is in use; ask whoever invited you to free one' USING ERRCODE = 'invalid_parameter_value';
    END IF;
  END IF;
  v_role := v.data -> 'role';
  v_reach := v.data -> 'reach';
  INSERT INTO public.users (account_id, id, email, name, reach)
  VALUES (t.account_id, v_user, v_email, split_part(v_email, '@', 1),
          CASE WHEN v.sub_account_id IS NULL AND jsonb_typeof(v_reach) = 'object' AND v_reach ? 'all' THEN 'all' ELSE 'chosen' END);
  INSERT INTO identity.subjects (account_id, subject, user_id) VALUES (t.account_id, v_subject, v_user);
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

CREATE FUNCTION public.platform_one_waiting_invitation()
  RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_email text := lower(btrim(coalesce(NEW.data ->> 'email', '')));
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.kind = 'invitation' AND OLD.data ->> 'status' = 'waiting' AND OLD.deleted_at IS NULL THEN
    RETURN NEW;
  END IF;
  IF NEW.deleted_at IS NOT NULL OR v_email = '' THEN
    RETURN NEW;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('sign-in:' || NEW.account_id::text || '::' || v_email, 0));
  IF EXISTS (SELECT 1 FROM public.users u WHERE u.account_id = NEW.account_id AND u.email = v_email) THEN
    RAISE EXCEPTION '% is already a User of this Account', v_email USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.platform_objects o
     WHERE o.account_id = NEW.account_id AND o.kind = 'invitation' AND o.id <> NEW.id AND o.deleted_at IS NULL
       AND o.sub_account_id IS NOT DISTINCT FROM NEW.sub_account_id
       AND o.data ->> 'status' = 'waiting' AND lower(btrim(o.data ->> 'email')) = v_email
       AND (o.data ->> 'expiresAt')::timestamptz > now()
  ) THEN
    RAISE EXCEPTION '% already has an invitation waiting here; cancel it to invite them again', v_email USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION public.platform_one_waiting_invitation() FROM PUBLIC;

CREATE TRIGGER platform_one_waiting_invitation
  BEFORE INSERT OR UPDATE ON public.platform_objects
  FOR EACH ROW
  WHEN (NEW.kind = 'invitation' AND NEW.data ->> 'status' = 'waiting')
  EXECUTE FUNCTION public.platform_one_waiting_invitation();
