-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE public.accounts DROP CONSTRAINT accounts_kind_check;
ALTER TABLE public.accounts ADD CONSTRAINT accounts_kind_check CHECK (kind IN ('agency', 'single-business', 'install'));
CREATE UNIQUE INDEX accounts_one_install ON public.accounts ((true)) WHERE kind = 'install';

CREATE FUNCTION tenancy.install_account_id() RETURNS uuid
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$ SELECT id FROM public.accounts WHERE kind = 'install' $$;
REVOKE ALL ON FUNCTION tenancy.install_account_id() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tenancy.install_account_id() TO mados_app;

CREATE FUNCTION tenancy.created() RETURNS uuid[]
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_made text := coalesce(current_setting('tenancy.created_account', true), '');
  v_from text := coalesce(current_setting('tenancy.created_from', true), '');
BEGIN
  IF v_made = '' OR v_from = '' OR t.principal_kind IS NULL THEN
    RETURN NULL;
  END IF;
  IF coalesce(current_setting('tenancy.created_seal', true), '') IS DISTINCT FROM
     tenancy.seal(ARRAY['created', v_made, v_from, t.principal_kind, t.principal_id, coalesce(t.on_behalf_of, '')]) THEN
    RAISE EXCEPTION 'the Account this transaction made was set outside tenancy.account_create'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN ARRAY[v_made::uuid, v_from::uuid];
END
$$;
REVOKE ALL ON FUNCTION tenancy.created() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tenancy.created() TO mados_app;

CREATE FUNCTION tenancy.created_account() RETURNS uuid
  LANGUAGE plpgsql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$ BEGIN RETURN (tenancy.created())[1]; END $$;
CREATE FUNCTION tenancy.created_from() RETURNS uuid
  LANGUAGE plpgsql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$ BEGIN RETURN (tenancy.created())[2]; END $$;
GRANT EXECUTE ON FUNCTION tenancy.created_account() TO mados_app;
GRANT EXECUTE ON FUNCTION tenancy.created_from() TO mados_app;

CREATE FUNCTION tenancy.account_create(p_name text, p_kind text, OUT account_id uuid, OUT brand_id uuid)
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_install uuid := tenancy.install_account_id();
  v_name text := btrim(coalesce(p_name, ''));
BEGIN
  IF v_install IS NULL OR t.account_id IS DISTINCT FROM v_install OR t.sub_account_id IS NOT NULL THEN
    RAISE EXCEPTION 'an Account is created only from the install''s own Account at Account scope'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT (t.principal_kind = 'operator' AND t.on_behalf_of IS NULL
          OR t.principal_kind = 'visitor' AND t.principal_id LIKE 'host:%' AND t.on_behalf_of IS NULL) THEN
    RAISE EXCEPTION 'only an Operator or a visitor of the install''s own host creates an Account'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF coalesce(current_setting('tenancy.created_account', true), '') <> '' THEN
    RAISE EXCEPTION 'this transaction created an Account already' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF v_name = '' OR length(v_name) > 200 THEN
    RAISE EXCEPTION 'an Account needs a name of 1 to 200 characters' USING ERRCODE = 'check_violation';
  END IF;
  IF p_kind IS NULL OR p_kind NOT IN ('agency', 'single-business') THEN
    RAISE EXCEPTION 'an Account is an agency or a single business' USING ERRCODE = 'check_violation';
  END IF;
  account_id := gen_random_uuid();
  brand_id := gen_random_uuid();
  INSERT INTO public.accounts (id, name, kind) VALUES (account_id, v_name, p_kind);
  INSERT INTO public.brands (account_id, id, name, is_default) VALUES (account_id, brand_id, v_name, true);
  PERFORM set_config('tenancy.created_account', account_id::text, true);
  PERFORM set_config('tenancy.created_from', v_install::text, true);
  PERFORM set_config('tenancy.created_seal',
    tenancy.seal(ARRAY['created', account_id::text, v_install::text, t.principal_kind, t.principal_id, coalesce(t.on_behalf_of, '')]), true);
END
$$;
REVOKE ALL ON FUNCTION tenancy.account_create(text, text) FROM PUBLIC;

CREATE FUNCTION tenancy.enter_created(p_account_id uuid) RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_made uuid[] := tenancy.created();
BEGIN
  IF v_made IS NULL OR p_account_id IS DISTINCT FROM v_made[1] OR t.account_id IS DISTINCT FROM v_made[2] OR t.sub_account_id IS NOT NULL THEN
    RAISE EXCEPTION 'a transaction enters only the Account it created, from where it created it'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM set_config('tenancy.account_id', p_account_id::text, true);
  PERFORM set_config('tenancy.sub_account_id', '', true);
  PERFORM set_config('tenancy.sub_account_ids', '{}', true);
  PERFORM set_config('tenancy.seal', tenancy.seal(tenancy.settings()), true);
END
$$;
REVOKE ALL ON FUNCTION tenancy.enter_created(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tenancy.enter_created(uuid) TO mados_app;
