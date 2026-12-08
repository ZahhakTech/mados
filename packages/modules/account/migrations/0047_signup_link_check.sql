-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION accounts_signup_check(p_token_hash text, OUT live boolean)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_install uuid := public.account_signup_visitor();
  v public.account_signups;
BEGIN
  SELECT * INTO v FROM public.account_signups s WHERE s.account_id = v_install AND s.token_hash = p_token_hash;
  live := FOUND
    AND v.used_at IS NULL
    AND v.expires_at > now()
    AND NOT EXISTS (SELECT 1 FROM public.account_signups n WHERE n.account_id = v_install AND n.email = v.email AND n.created_at > v.created_at)
    AND NOT EXISTS (SELECT 1 FROM public.users u WHERE u.email = v.email)
    AND NOT EXISTS (SELECT 1 FROM public.account_creations c WHERE c.owner_email = v.email);
END
$$;
REVOKE ALL ON FUNCTION accounts_signup_check(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION accounts_signup_check(text) TO mados_app;
