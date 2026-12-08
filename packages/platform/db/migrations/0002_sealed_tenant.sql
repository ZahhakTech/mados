-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE tenancy.seal_key (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  key bytea NOT NULL CHECK (octet_length(key) >= 30)
);
ALTER TABLE tenancy.seal_key ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenancy.seal_key FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON tenancy.seal_key TO mados_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON tenancy.seal_key FROM PUBLIC;
INSERT INTO tenancy.seal_key (key)
  VALUES (decode(replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''), 'hex'));

CREATE FUNCTION tenancy.settings() RETURNS text[]
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT ARRAY[
    coalesce(current_setting('tenancy.account_id', true), ''),
    coalesce(current_setting('tenancy.sub_account_id', true), ''),
    coalesce(current_setting('tenancy.sub_account_ids', true), ''),
    coalesce(current_setting('tenancy.principal_kind', true), ''),
    coalesce(current_setting('tenancy.principal_id', true), ''),
    coalesce(current_setting('tenancy.on_behalf_of', true), '')] $$;

CREATE FUNCTION tenancy.seal(p_settings text[]) RETURNS text
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$
    SELECT encode(sha256(k.key || sha256(k.key || convert_to(
      array_to_json(p_settings || extract(epoch FROM transaction_timestamp())::text)::text, 'UTF8'))), 'hex')
    FROM tenancy.seal_key k
  $$;
REVOKE ALL ON FUNCTION tenancy.seal(text[]) FROM PUBLIC;

CREATE FUNCTION tenancy.verified() RETURNS text[]
  LANGUAGE plpgsql STABLE PARALLEL SAFE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_settings text[] := tenancy.settings();
  v_seal text := coalesce(current_setting('tenancy.seal', true), '');
BEGIN
  IF v_seal = '' AND v_settings = ARRAY['', '', '', '', '', '']::text[] THEN
    RETURN NULL;
  END IF;
  IF v_seal IS DISTINCT FROM tenancy.seal(v_settings) THEN
    RAISE EXCEPTION 'the tenant of this transaction was set or changed outside tenancy.enter'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN v_settings;
END
$$;
REVOKE ALL ON FUNCTION tenancy.verified() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tenancy.verified() TO mados_app;

CREATE OR REPLACE FUNCTION tenancy.account_id() RETURNS uuid
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT nullif((tenancy.verified())[1], '')::uuid $$;

CREATE OR REPLACE FUNCTION tenancy.sub_account_id() RETURNS uuid
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT nullif((tenancy.verified())[2], '')::uuid $$;

CREATE OR REPLACE FUNCTION tenancy.sub_account_ids() RETURNS uuid[]
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT coalesce(nullif((tenancy.verified())[3], '')::uuid[], '{}'::uuid[]) $$;

CREATE FUNCTION tenancy.principal_kind() RETURNS text
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT nullif((tenancy.verified())[4], '') $$;

CREATE FUNCTION tenancy.principal_id() RETURNS text
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT nullif((tenancy.verified())[5], '') $$;

CREATE FUNCTION tenancy.on_behalf_of() RETURNS text
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT nullif((tenancy.verified())[6], '') $$;

CREATE OR REPLACE FUNCTION tenancy.enter(
  p_account_id uuid,
  p_sub_account_id uuid,
  p_principal_kind text,
  p_principal_id text,
  p_on_behalf_of text
) RETURNS uuid[]
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_user_text text;
  v_user_id uuid;
  v_reach text;
  v_scope uuid[];
BEGIN
  IF coalesce(current_setting('tenancy.account_id', true), '') <> ''
     OR coalesce(current_setting('tenancy.seal', true), '') <> '' THEN
    RAISE EXCEPTION 'this transaction already has a tenant' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_account_id IS NULL THEN
    RAISE EXCEPTION 'a tenant context needs an Account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_principal_kind IS NULL OR p_principal_kind NOT IN (
    'user', 'connected-assistant', 'in-app-assistant', 'live-ai-agent', 'routine', 'workflow-ai-step',
    'workflow', 'app', 'operator', 'import', 'member', 'visitor', 'system'
  ) THEN
    RAISE EXCEPTION 'unknown principal kind %', p_principal_kind USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF coalesce(p_principal_id, '') = '' THEN
    RAISE EXCEPTION 'a principal needs an id' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_principal_kind = 'operator' THEN
    RAISE EXCEPTION 'operators reach customer data only with the customer''s approval, which is not built yet'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.accounts WHERE id = p_account_id) THEN
    RAISE EXCEPTION 'Account % does not exist', p_account_id USING ERRCODE = 'insufficient_privilege';
  END IF;

  v_user_text := CASE WHEN p_principal_kind = 'user' THEN p_principal_id ELSE p_on_behalf_of END;
  IF v_user_text IS NOT NULL THEN
    IF v_user_text !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      RAISE EXCEPTION 'User id % is not a UUID', v_user_text USING ERRCODE = 'insufficient_privilege';
    END IF;
    v_user_id := v_user_text::uuid;
    SELECT reach INTO v_reach FROM public.users
      WHERE account_id = p_account_id AND id = v_user_id AND deactivated_at IS NULL;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'User % is not an active User of this Account', v_user_id
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;

  IF p_sub_account_id IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM public.sub_accounts WHERE id = p_sub_account_id AND account_id = p_account_id) THEN
      RAISE EXCEPTION 'Sub-account % is not in this Account', p_sub_account_id
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF v_user_id IS NOT NULL AND NOT (
      v_reach = 'all'
      OR (v_reach = 'chosen' AND EXISTS (
        SELECT 1 FROM public.user_reach
        WHERE sub_account_id = p_sub_account_id AND account_id = p_account_id AND user_id = v_user_id
      ))
    ) THEN
      RAISE EXCEPTION 'Sub-account % is outside the reach of User %', p_sub_account_id, v_user_id
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    v_scope := ARRAY[p_sub_account_id];
  ELSE
    IF v_user_id IS NULL THEN
      RAISE EXCEPTION 'Account scope needs a User whose reach it covers' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF v_reach = 'all' THEN
      SELECT coalesce(array_agg(id ORDER BY id), '{}') INTO v_scope
        FROM public.sub_accounts WHERE account_id = p_account_id;
    ELSIF v_reach = 'chosen' THEN
      SELECT coalesce(array_agg(sub_account_id ORDER BY sub_account_id), '{}') INTO v_scope
        FROM public.user_reach WHERE account_id = p_account_id AND user_id = v_user_id;
    ELSE
      v_scope := '{}';
    END IF;
  END IF;

  PERFORM set_config('tenancy.account_id', p_account_id::text, true);
  PERFORM set_config('tenancy.sub_account_id', coalesce(p_sub_account_id::text, ''), true);
  PERFORM set_config('tenancy.sub_account_ids', v_scope::text, true);
  PERFORM set_config('tenancy.principal_kind', p_principal_kind, true);
  PERFORM set_config('tenancy.principal_id', p_principal_id, true);
  PERFORM set_config('tenancy.on_behalf_of', coalesce(p_on_behalf_of, ''), true);
  PERFORM set_config('tenancy.seal', tenancy.seal(tenancy.settings()), true);
  RETURN v_scope;
END
$$;
