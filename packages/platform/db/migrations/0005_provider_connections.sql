-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE tenancy.provider_connections (
  account_id uuid NOT NULL REFERENCES public.accounts (id),
  sub_account_id uuid,
  id uuid NOT NULL,
  provider text NOT NULL CHECK (provider ~ '^[a-z0-9][a-z0-9._-]{0,63}$'),
  ref text NOT NULL CHECK (ref <> '' AND length(ref) <= 200),
  secrets text[] NOT NULL CHECK (cardinality(secrets) BETWEEN 1 AND 3 AND array_position(secrets, NULL) IS NULL AND '' <> ALL (secrets)),
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  PRIMARY KEY (account_id, id),
  UNIQUE (id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES public.sub_accounts (id, account_id)
);
CREATE UNIQUE INDEX provider_connections_live_ref ON tenancy.provider_connections (provider, ref) WHERE revoked_at IS NULL;

ALTER TABLE tenancy.provider_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenancy.provider_connections FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON tenancy.provider_connections TO mados_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON tenancy.provider_connections FROM PUBLIC;

CREATE FUNCTION tenancy.provider_connection(p_provider text, p_ref text)
  RETURNS TABLE (id uuid, account_id uuid, sub_account_id uuid, secrets text[])
  LANGUAGE sql STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT c.id, c.account_id, c.sub_account_id, c.secrets FROM tenancy.provider_connections c
    WHERE c.provider = p_provider AND c.ref = p_ref AND c.revoked_at IS NULL
  $$;
REVOKE ALL ON FUNCTION tenancy.provider_connection(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tenancy.provider_connection(text, text) TO mados_app;

CREATE FUNCTION tenancy.provider_connection_add(p_id uuid, p_provider text, p_ref text, p_secrets text[])
  RETURNS uuid
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_account uuid := tenancy.account_id();
  v_kind text := tenancy.principal_kind();
BEGIN
  IF v_account IS NULL THEN
    RAISE EXCEPTION 'a provider connection is added inside a tenant transaction' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF v_kind IN ('provider', 'visitor', 'system') THEN
    RAISE EXCEPTION 'a % may not add a provider connection', v_kind USING ERRCODE = 'insufficient_privilege';
  END IF;
  INSERT INTO tenancy.provider_connections (account_id, sub_account_id, id, provider, ref, secrets)
    VALUES (v_account, tenancy.sub_account_id(), coalesce(p_id, gen_random_uuid()), p_provider, p_ref, p_secrets)
    RETURNING id INTO p_id;
  RETURN p_id;
END
$$;
REVOKE ALL ON FUNCTION tenancy.provider_connection_add(uuid, text, text, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tenancy.provider_connection_add(uuid, text, text, text[]) TO mados_app;

CREATE FUNCTION tenancy.provider_connection_change(p_id uuid, p_secrets text[])
  RETURNS boolean
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_account uuid := tenancy.account_id();
  v_kind text := tenancy.principal_kind();
BEGIN
  IF v_account IS NULL THEN
    RAISE EXCEPTION 'a provider connection is changed inside a tenant transaction' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF v_kind IN ('provider', 'visitor', 'system') THEN
    RAISE EXCEPTION 'a % may not change a provider connection', v_kind USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE tenancy.provider_connections c
    SET secrets = coalesce(p_secrets, c.secrets),
        revoked_at = CASE WHEN p_secrets IS NULL THEN now() ELSE NULL END
    WHERE c.account_id = v_account AND c.id = p_id AND c.revoked_at IS NULL
      AND (c.sub_account_id = ANY (tenancy.sub_account_ids()) OR (c.sub_account_id IS NULL AND tenancy.sub_account_id() IS NULL));
  RETURN FOUND;
END
$$;
REVOKE ALL ON FUNCTION tenancy.provider_connection_change(uuid, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tenancy.provider_connection_change(uuid, text[]) TO mados_app;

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
    'workflow', 'app', 'operator', 'import', 'member', 'visitor', 'system', 'provider'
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

  IF p_principal_kind = 'provider' THEN
    IF p_on_behalf_of IS NOT NULL THEN
      RAISE EXCEPTION 'a provider acts for no User' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF p_principal_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' OR NOT EXISTS (
      SELECT 1 FROM tenancy.provider_connections c
      WHERE c.account_id = p_account_id AND c.id = p_principal_id::uuid AND c.revoked_at IS NULL
        AND c.sub_account_id IS NOT DISTINCT FROM p_sub_account_id
    ) THEN
      RAISE EXCEPTION 'provider connection % is not live at this scope', p_principal_id
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF p_sub_account_id IS NOT NULL THEN
      v_scope := ARRAY[p_sub_account_id];
    ELSE
      SELECT coalesce(array_agg(id ORDER BY id), '{}') INTO v_scope
        FROM public.sub_accounts WHERE account_id = p_account_id;
    END IF;
  ELSE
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
