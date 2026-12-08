-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION public.platform_operator_invite(p_id uuid, p_email text, p_link_hash text)
  RETURNS SETOF public.platform_objects
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_install uuid := tenancy.install_account_id();
  v_email text := lower(btrim(coalesce(p_email, '')));
  v_brand uuid;
  v_first boolean;
BEGIN
  IF t.account_id IS NULL OR v_install IS NULL OR t.account_id IS DISTINCT FROM v_install OR t.sub_account_id IS NOT NULL
     OR t.principal_kind IS DISTINCT FROM 'operator' OR t.on_behalf_of IS NOT NULL OR p_id IS NULL THEN
    RAISE EXCEPTION 'only an Operator, in our staff realm, invites an Operator' USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM 1 FROM public.accounts a WHERE a.id = v_install FOR UPDATE;
  v_first := NOT EXISTS (SELECT 1 FROM public.users u WHERE u.account_id = v_install AND u.deactivated_at IS NULL);
  IF NOT v_first AND NOT EXISTS (
    SELECT 1 FROM public.users u WHERE u.account_id = v_install AND u.id::text = t.principal_id AND u.deactivated_at IS NULL
  ) THEN
    RAISE EXCEPTION 'only one of our Operators invites another' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF coalesce(p_link_hash, '') !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'an Operator invitation keeps its link''s SHA-256' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF v_email !~ '^[^@[:space:]]+@[^@[:space:]]+$' THEN
    RAISE EXCEPTION '"%" is not an email address', p_email USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF EXISTS (SELECT 1 FROM public.users u WHERE u.account_id = v_install AND u.email = v_email) THEN
    RAISE EXCEPTION '% is already one of our Operators', v_email USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT b.id INTO v_brand FROM public.brands b WHERE b.account_id = v_install AND b.is_default;
  IF v_brand IS NULL THEN
    RAISE EXCEPTION 'our staff realm has no Brand yet' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF v_first THEN
    UPDATE public.platform_objects o
       SET data = o.data || '{"status": "cancelled"}'::jsonb, version = o.version + 1, updated_at = now()
     WHERE o.account_id = v_install AND o.kind = 'invitation' AND o.deleted_at IS NULL
       AND o.data ->> 'status' = 'waiting' AND o.data ->> 'operator' = 'true';
  END IF;
  RETURN QUERY
    INSERT INTO public.platform_objects AS o (account_id, id, sub_account_id, kind, user_id, data)
    VALUES (v_install, p_id, NULL, 'invitation', NULL,
            jsonb_build_object(
              'email', v_email,
              'role', '{"builtIn": "owner"}'::jsonb,
              'reach', '{"all": true}'::jsonb,
              'brandId', v_brand,
              'status', 'waiting',
              'operator', true,
              'linkHash', p_link_hash,
              'expiresAt', to_char((now() + interval '7 days') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
    RETURNING o.*;
END
$$;
REVOKE ALL ON FUNCTION public.platform_operator_invite(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.platform_operator_invite(uuid, text, text) TO mados_app;
