-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION tenancy.enter_signed_in(p_ticket_sha256 text)
  RETURNS TABLE (user_id uuid, brand_id uuid, auth_request text, permission_version bigint)
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_user uuid;
  v_brand uuid;
  v_request text;
  v_version bigint;
BEGIN
  IF t.account_id IS NULL OR t.sub_account_id IS NOT NULL OR t.on_behalf_of IS NOT NULL
     OR t.principal_kind IS DISTINCT FROM 'visitor' OR t.principal_id NOT LIKE 'host:%'
     OR coalesce(current_setting('tenancy.outer', true), '') <> ''
     OR coalesce(current_setting('tenancy.created_account', true), '') <> ''
     OR coalesce(current_setting('tenancy.signed_in_from', true), '') <> '' THEN
    RAISE EXCEPTION 'only a visitor of a Brand''s host, at its Account scope, signs in as a User'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT c.user_id, c.brand_id, c.auth_request INTO v_user, v_brand, v_request
    FROM identity.connect_ticket_take(p_ticket_sha256) c;
  IF v_user IS NULL THEN
    RETURN;
  END IF;
  SELECT u.permission_version INTO v_version FROM public.users u WHERE u.account_id = t.account_id AND u.id = v_user;
  PERFORM set_config('tenancy.account_id', '', true);
  PERFORM set_config('tenancy.seal', '', true);
  PERFORM tenancy.enter(t.account_id, NULL, 'user', v_user::text, NULL, v_brand);
  PERFORM set_config('tenancy.signed_in_from', t.principal_id, true);
  PERFORM set_config('tenancy.signed_in_seal', tenancy.seal(ARRAY['signed-in', t.principal_id, t.account_id::text, v_user::text]), true);
  RETURN QUERY SELECT v_user, v_brand, v_request, v_version;
END
$$;
REVOKE ALL ON FUNCTION tenancy.enter_signed_in(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tenancy.enter_signed_in(text) TO mados_app;

CREATE FUNCTION tenancy.signed_in_from() RETURNS text
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_from text := coalesce(current_setting('tenancy.signed_in_from', true), '');
BEGIN
  IF v_from = '' OR t.principal_kind IS DISTINCT FROM 'user' OR t.on_behalf_of IS NOT NULL THEN
    RETURN NULL;
  END IF;
  IF coalesce(current_setting('tenancy.signed_in_seal', true), '') IS DISTINCT FROM
     tenancy.seal(ARRAY['signed-in', v_from, t.account_id::text, t.principal_id]) THEN
    RAISE EXCEPTION 'the visitor this transaction signed in from was set outside tenancy.enter_signed_in'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN v_from;
END
$$;
REVOKE ALL ON FUNCTION tenancy.signed_in_from() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tenancy.signed_in_from() TO mados_app;
