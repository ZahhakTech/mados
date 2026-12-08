-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE account_signups ADD COLUMN kind text NOT NULL DEFAULT 'agency' CHECK (kind IN ('agency', 'single-business'));

CREATE FUNCTION accounts_signup_start(p_email text, p_name text, p_account_name text, p_opened_from text, p_token_hash text, p_kind text,
                                      OUT signup_id uuid, OUT link_expires_at timestamptz, OUT in_use boolean, OUT retry_after integer)
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_install uuid := public.account_signup_visitor();
BEGIN
  IF p_kind IS NULL OR p_kind NOT IN ('agency', 'single-business') THEN
    RAISE EXCEPTION 'a sign-up is for an agency or a single business' USING ERRCODE = 'check_violation';
  END IF;
  SELECT s.signup_id, s.link_expires_at, s.in_use, s.retry_after INTO signup_id, link_expires_at, in_use, retry_after
    FROM public.accounts_signup_start(p_email, p_name, p_account_name, p_opened_from, p_token_hash) s;
  IF signup_id IS NOT NULL THEN
    UPDATE public.account_signups s SET kind = p_kind WHERE s.account_id = v_install AND s.id = signup_id;
  END IF;
END
$$;
REVOKE ALL ON FUNCTION accounts_signup_start(text, text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION accounts_signup_start(text, text, text, text, text, text) TO mados_app;

CREATE OR REPLACE FUNCTION accounts_signup_verify(p_token_hash text, OUT made_account uuid, OUT made_brand uuid, OUT owner_email text, OUT owner_name text)
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_install uuid := public.account_signup_visitor();
  v public.account_signups;
  v_made uuid;
  v_brand uuid;
BEGIN
  SELECT * INTO v FROM public.account_signups s WHERE s.account_id = v_install AND s.token_hash = p_token_hash;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'this link is not one of ours' USING ERRCODE = 'no_data_found';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('account-creation:' || v.email, 0));
  SELECT * INTO v FROM public.account_signups s WHERE s.account_id = v_install AND s.id = v.id FOR UPDATE;
  IF v.used_at IS NOT NULL
     OR EXISTS (SELECT 1 FROM public.account_signups n WHERE n.account_id = v_install AND n.email = v.email AND n.created_at > v.created_at)
     OR EXISTS (SELECT 1 FROM public.users u WHERE u.email = v.email)
     OR EXISTS (SELECT 1 FROM public.account_creations c WHERE c.owner_email = v.email) THEN
    RAISE EXCEPTION 'this link no longer creates an Account' USING ERRCODE = 'no_data_found';
  END IF;
  IF v.expires_at <= now() THEN
    RAISE EXCEPTION 'this link expired; sign up again for a new one' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT m.made_account, m.made_brand INTO v_made, v_brand FROM public.account_creation_make(v.email, 'signup', v.account_name, v.kind) m;
  UPDATE public.account_signups s SET used_at = now(), made_account = v_made WHERE s.account_id = v_install AND s.id = v.id;
  made_account := v_made;
  made_brand := v_brand;
  owner_email := v.email;
  owner_name := v.name;
END
$$;
