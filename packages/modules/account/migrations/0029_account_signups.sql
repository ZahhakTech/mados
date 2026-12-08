-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE account_signups (
  account_id uuid NOT NULL REFERENCES accounts (id),
  id uuid NOT NULL,
  email text NOT NULL CHECK (email <> '' AND email = lower(btrim(email))),
  email_domain text NOT NULL CHECK (email_domain <> ''),
  name text NOT NULL CHECK (btrim(name) <> ''),
  account_name text NOT NULL CHECK (btrim(account_name) <> '' AND length(btrim(account_name)) <= 200),
  opened_from text,
  token_hash text CHECK (token_hash IS NULL OR token_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  made_account uuid REFERENCES accounts (id),
  PRIMARY KEY (account_id, id)
);
CREATE UNIQUE INDEX account_signups_token ON account_signups (token_hash) WHERE token_hash IS NOT NULL;
CREATE INDEX account_signups_email ON account_signups (account_id, email, created_at);
CREATE INDEX account_signups_domain ON account_signups (account_id, email_domain, created_at);
CREATE INDEX account_signups_from ON account_signups (account_id, opened_from, created_at) WHERE opened_from IS NOT NULL;

ALTER TABLE account_signups ENABLE ROW LEVEL SECURITY;
ALTER TABLE account_signups FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON account_signups TO mados_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON account_signups FROM PUBLIC;

CREATE FUNCTION account_signup_visitor() RETURNS uuid
  LANGUAGE plpgsql
  STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_install uuid := tenancy.install_account_id();
BEGIN
  IF t.principal_kind IS DISTINCT FROM 'visitor' OR t.principal_id NOT LIKE 'host:%' OR t.on_behalf_of IS NOT NULL OR v_install IS NULL
     OR t.account_id IS DISTINCT FROM v_install OR t.sub_account_id IS NOT NULL THEN
    RAISE EXCEPTION 'signing up is a page of our neutral host' USING ERRCODE = 'no_data_found';
  END IF;
  RETURN v_install;
END
$$;
REVOKE ALL ON FUNCTION account_signup_visitor() FROM PUBLIC;

CREATE FUNCTION accounts_signup_start(p_email text, p_name text, p_account_name text, p_opened_from text, p_token_hash text,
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
  PERFORM pg_advisory_xact_lock(hashtextextended('account-signup-domain:' || v_domain, 0));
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
   WHERE s.account_id = v_install AND s.email_domain = v_domain AND s.created_at > now() - interval '1 day';
  IF v_count >= 20 THEN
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

CREATE FUNCTION accounts_signup_verify(p_token_hash text, OUT made_account uuid, OUT made_brand uuid, OUT owner_email text, OUT owner_name text)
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
  SELECT m.made_account, m.made_brand INTO v_made, v_brand FROM public.account_creation_make(v.email, 'signup', v.account_name, 'agency') m;
  UPDATE public.account_signups s SET used_at = now(), made_account = v_made WHERE s.account_id = v_install AND s.id = v.id;
  made_account := v_made;
  made_brand := v_brand;
  owner_email := v.email;
  owner_name := v.name;
END
$$;
REVOKE ALL ON FUNCTION accounts_signup_verify(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION accounts_signup_verify(text) TO mados_app;
