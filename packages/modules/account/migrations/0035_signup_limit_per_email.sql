-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE OR REPLACE FUNCTION accounts_signup_start(p_email text, p_name text, p_account_name text, p_opened_from text, p_token_hash text,
                                                 OUT signup_id uuid, OUT link_expires_at timestamptz, OUT in_use boolean, OUT retry_after integer)
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_install uuid := public.account_signup_visitor();
  v_email text := lower(btrim(coalesce(p_email, '')));
  v_domain text := split_part(lower(btrim(coalesce(p_email, ''))), '@', 2);
  v_oldest timestamptz;
  v_count integer;
BEGIN
  IF v_email !~ '^[^@[:space:]]+@[^@[:space:]]+$' OR v_domain = '' THEN
    RAISE EXCEPTION 'a sign-up is made with an email address' USING ERRCODE = 'check_violation';
  END IF;
  IF coalesce(p_token_hash, '') !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'a sign-up''s link is kept as its hash' USING ERRCODE = 'check_violation';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('account-signup-email:' || v_email, 0));
  IF p_opened_from IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('account-signup-from:' || p_opened_from, 0));
    SELECT count(*), min(s.created_at) INTO v_count, v_oldest FROM public.account_signups s
     WHERE s.account_id = v_install AND s.opened_from = p_opened_from AND s.created_at > now() - interval '1 hour';
    IF v_count >= 5 THEN
      retry_after := greatest(1, ceil(extract(epoch FROM (v_oldest + interval '1 hour' - now())))::integer);
      RETURN;
    END IF;
  END IF;
  SELECT count(*), min(s.created_at) INTO v_count, v_oldest FROM public.account_signups s
   WHERE s.account_id = v_install AND s.email = v_email AND s.created_at > now() - interval '1 day';
  IF v_count >= 5 THEN
    retry_after := greatest(1, ceil(extract(epoch FROM (v_oldest + interval '1 day' - now())))::integer);
    RETURN;
  END IF;
  in_use := EXISTS (SELECT 1 FROM public.users u WHERE u.email = v_email)
         OR EXISTS (SELECT 1 FROM public.account_creations c WHERE c.owner_email = v_email);
  signup_id := gen_random_uuid();
  link_expires_at := now() + interval '24 hours';
  INSERT INTO public.account_signups (account_id, id, email, email_domain, name, account_name, opened_from, token_hash, expires_at)
  VALUES (v_install, signup_id, v_email, v_domain, btrim(p_name), btrim(p_account_name), p_opened_from,
          CASE WHEN in_use THEN NULL ELSE p_token_hash END, link_expires_at);
END
$$;
REVOKE ALL ON FUNCTION accounts_signup_start(text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION accounts_signup_start(text, text, text, text, text) TO mados_app;
