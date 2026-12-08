-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE account_creations (
  account_id uuid NOT NULL REFERENCES accounts (id),
  id uuid NOT NULL REFERENCES accounts (id),
  owner_email text NOT NULL CHECK (owner_email <> '' AND owner_email = lower(btrim(owner_email))),
  made_by text NOT NULL CHECK (made_by IN ('operator', 'first-run', 'signup')),
  answer jsonb CHECK (answer IS NULL OR jsonb_typeof(answer) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, id)
);
CREATE UNIQUE INDEX account_creations_owner ON account_creations (account_id, owner_email);
CREATE UNIQUE INDEX account_creations_made ON account_creations (id);

ALTER TABLE account_creations ENABLE ROW LEVEL SECURITY;
ALTER TABLE account_creations FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON account_creations TO mados_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON account_creations FROM PUBLIC;

CREATE FUNCTION accounts_first_run_open() RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$ SELECT tenancy.install_account_id() IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.accounts a WHERE a.kind <> 'install') $$;
REVOKE ALL ON FUNCTION accounts_first_run_open() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION accounts_first_run_open() TO mados_app;

CREATE FUNCTION account_creation_make(p_owner_email text, p_made_by text, p_name text, p_kind text, OUT made_account uuid, OUT made_brand uuid)
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('account-creation:first-run', 0));
  SELECT c.account_id, c.brand_id INTO made_account, made_brand FROM tenancy.account_create(p_name, p_kind) c;
  INSERT INTO public.account_creations (account_id, id, owner_email, made_by)
  VALUES (tenancy.created_from(), made_account, p_owner_email, p_made_by);
END
$$;
REVOKE ALL ON FUNCTION account_creation_make(text, text, text, text) FROM PUBLIC;

CREATE FUNCTION accounts_create_by_operator(p_name text, p_kind text, p_owner_email text, OUT made_account uuid, OUT made_brand uuid, OUT first_answer jsonb)
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_install uuid := tenancy.install_account_id();
  v_email text := lower(btrim(coalesce(p_owner_email, '')));
BEGIN
  IF t.principal_kind IS DISTINCT FROM 'operator' OR t.on_behalf_of IS NOT NULL OR v_install IS NULL
     OR t.account_id IS DISTINCT FROM v_install OR t.sub_account_id IS NOT NULL THEN
    RAISE EXCEPTION 'only an Operator of our staff realm creates an Account for someone' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF v_email !~ '^[^@[:space:]]+@[^@[:space:]]+$' THEN
    RAISE EXCEPTION 'an Account''s Owner is named by an email address' USING ERRCODE = 'check_violation';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('account-creation:' || v_email, 0));
  SELECT c.id, c.answer INTO made_account, first_answer FROM public.account_creations c WHERE c.account_id = v_install AND c.owner_email = v_email;
  IF FOUND THEN
    RETURN;
  END IF;
  SELECT m.made_account, m.made_brand INTO made_account, made_brand FROM public.account_creation_make(v_email, 'operator', p_name, p_kind) m;
END
$$;
REVOKE ALL ON FUNCTION accounts_create_by_operator(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION accounts_create_by_operator(text, text, text) TO mados_app;

CREATE FUNCTION accounts_first_run(p_name text, p_owner_email text, OUT made_account uuid, OUT made_brand uuid)
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_install uuid := tenancy.install_account_id();
  v_email text := lower(btrim(coalesce(p_owner_email, '')));
BEGIN
  IF t.principal_kind IS DISTINCT FROM 'visitor' OR t.principal_id NOT LIKE 'host:%' OR t.on_behalf_of IS NOT NULL OR v_install IS NULL
     OR t.account_id IS DISTINCT FROM v_install OR t.sub_account_id IS NOT NULL THEN
    RAISE EXCEPTION 'the first run is a page of the install''s own host' USING ERRCODE = 'no_data_found';
  END IF;
  IF v_email !~ '^[^@[:space:]]+@[^@[:space:]]+$' THEN
    RAISE EXCEPTION 'an Account''s Owner is named by an email address' USING ERRCODE = 'check_violation';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('account-creation:first-run', 0));
  IF EXISTS (SELECT 1 FROM public.accounts a WHERE a.kind <> 'install') THEN
    RAISE EXCEPTION 'this install holds an Account already, so its first run is over' USING ERRCODE = 'no_data_found';
  END IF;
  SELECT m.made_account, m.made_brand INTO made_account, made_brand FROM public.account_creation_make(v_email, 'first-run', p_name, 'agency') m;
END
$$;
REVOKE ALL ON FUNCTION accounts_first_run(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION accounts_first_run(text, text) TO mados_app;

CREATE FUNCTION accounts_creation_answer(p_answer jsonb) RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_made uuid := tenancy.created_account();
  v_from uuid := tenancy.created_from();
BEGIN
  IF v_made IS NULL OR v_from IS NULL OR p_answer IS NULL OR jsonb_typeof(p_answer) <> 'object' THEN
    RAISE EXCEPTION 'only the transaction that created an Account keeps its answer' USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE public.account_creations c SET answer = p_answer WHERE c.account_id = v_from AND c.id = v_made AND c.answer IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'the answer of this Account''s creation is kept already' USING ERRCODE = 'insufficient_privilege';
  END IF;
END
$$;
REVOKE ALL ON FUNCTION accounts_creation_answer(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION accounts_creation_answer(jsonb) TO mados_app;
