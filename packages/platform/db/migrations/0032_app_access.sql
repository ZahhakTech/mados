-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE tenancy.app_access (
  account_id uuid NOT NULL REFERENCES public.accounts (id),
  app_id uuid NOT NULL,
  whole_account boolean NOT NULL,
  sub_account_ids uuid[] NOT NULL CHECK (array_position(sub_account_ids, NULL) IS NULL),
  revoked_at timestamptz,
  PRIMARY KEY (account_id, app_id),
  CHECK (NOT whole_account OR sub_account_ids = '{}')
);

ALTER TABLE tenancy.app_access ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenancy.app_access FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON tenancy.app_access TO mados_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON tenancy.app_access FROM PUBLIC;

CREATE FUNCTION tenancy.app_id_of(p_principal_id text) RETURNS uuid
  LANGUAGE sql IMMUTABLE PARALLEL SAFE
  SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT CASE WHEN p_principal_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN p_principal_id::uuid END
  $$;
REVOKE ALL ON FUNCTION tenancy.app_id_of(text) FROM PUBLIC;

CREATE FUNCTION tenancy.app_access_put(p_app_id uuid, p_whole_account boolean, p_sub_account_ids uuid[], p_revoked boolean)
  RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_tenant tenancy.tenant := tenancy.current();
  v_user text;
BEGIN
  IF v_tenant.account_id IS NULL THEN
    RAISE EXCEPTION 'an App''s reach is recorded only inside a tenant transaction' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_app_id IS NULL THEN
    RAISE EXCEPTION 'an App''s reach needs its id' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_revoked THEN
    INSERT INTO tenancy.app_access AS a (account_id, app_id, whole_account, sub_account_ids, revoked_at)
      VALUES (v_tenant.account_id, p_app_id, false, '{}', now())
      ON CONFLICT (account_id, app_id) DO UPDATE SET revoked_at = coalesce(a.revoked_at, now());
    RETURN;
  END IF;
  v_user := CASE
    WHEN v_tenant.principal_kind = 'user' AND v_tenant.on_behalf_of IS NULL THEN v_tenant.principal_id
    WHEN v_tenant.principal_kind IN ('connected-assistant', 'in-app-assistant', 'routine') THEN v_tenant.on_behalf_of
  END;
  IF v_user IS NULL OR v_user !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RAISE EXCEPTION 'only a User, or an agent acting for one, gives a key or App its reach' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF coalesce(p_whole_account, false) THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.users u
      WHERE u.account_id = v_tenant.account_id AND u.id = v_user::uuid AND u.reach = 'all' AND u.deactivated_at IS NULL
    ) THEN
      RAISE EXCEPTION 'only a User who reaches every Sub-account gives a key or App the whole Account' USING ERRCODE = 'insufficient_privilege';
    END IF;
  ELSIF p_sub_account_ids IS NULL OR array_position(p_sub_account_ids, NULL) IS NOT NULL
        OR NOT (p_sub_account_ids <@ v_tenant.sub_account_ids) THEN
    RAISE EXCEPTION 'the key or App names a Sub-account outside this transaction''s scope' USING ERRCODE = 'insufficient_privilege';
  END IF;
  INSERT INTO tenancy.app_access AS a (account_id, app_id, whole_account, sub_account_ids)
    VALUES (v_tenant.account_id, p_app_id, coalesce(p_whole_account, false),
            CASE WHEN coalesce(p_whole_account, false) THEN '{}'::uuid[] ELSE p_sub_account_ids END)
    ON CONFLICT (account_id, app_id) DO UPDATE
      SET whole_account = excluded.whole_account, sub_account_ids = excluded.sub_account_ids;
END
$$;
REVOKE ALL ON FUNCTION tenancy.app_access_put(uuid, boolean, uuid[], boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tenancy.app_access_put(uuid, boolean, uuid[], boolean) TO mados_app;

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
  v_app_whole boolean;
  v_app_subs uuid[];
  v_app_revoked boolean;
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
  IF p_principal_kind = 'operator' AND p_on_behalf_of IS NOT NULL THEN
    RAISE EXCEPTION 'an Operator acts for no User' USING ERRCODE = 'insufficient_privilege';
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
      IF p_principal_kind = 'operator' AND NOT EXISTS (
        SELECT 1 FROM tenancy.operator_access o
        WHERE o.account_id = p_account_id AND o.operator_id = p_principal_id
          AND o.revoked_at IS NULL AND o.expires_at > now() AND p_sub_account_id = ANY (o.sub_account_ids)
      ) THEN
        RAISE EXCEPTION 'no live approval of this customer names Sub-account % for this Operator', p_sub_account_id
          USING ERRCODE = 'insufficient_privilege';
      END IF;
      IF p_principal_kind = 'app' THEN
        SELECT a.whole_account, a.sub_account_ids, a.revoked_at IS NOT NULL INTO v_app_whole, v_app_subs, v_app_revoked
          FROM tenancy.app_access a WHERE a.account_id = p_account_id AND a.app_id = tenancy.app_id_of(p_principal_id);
        IF FOUND AND v_app_revoked THEN
          RAISE EXCEPTION 'App % is revoked in this Account', p_principal_id USING ERRCODE = 'insufficient_privilege';
        END IF;
        IF FOUND AND NOT (v_app_whole OR p_sub_account_id = ANY (v_app_subs)) THEN
          RAISE EXCEPTION 'Sub-account % is outside the reach of App %', p_sub_account_id, p_principal_id
            USING ERRCODE = 'insufficient_privilege';
        END IF;
      END IF;
      v_scope := ARRAY[p_sub_account_id];
    ELSE
      IF v_user_id IS NULL THEN
        IF (p_principal_kind = 'visitor' AND p_principal_id LIKE 'host:%' OR p_principal_kind = 'system' AND p_principal_id = 'due-events')
           AND p_on_behalf_of IS NULL THEN
          v_scope := '{}';
        ELSIF p_principal_kind = 'app' THEN
          IF NOT EXISTS (
            SELECT 1 FROM tenancy.app_access a
            WHERE a.account_id = p_account_id AND a.app_id = tenancy.app_id_of(p_principal_id)
              AND a.whole_account AND a.revoked_at IS NULL
          ) THEN
            RAISE EXCEPTION 'Account scope needs an App whose key or install covers the whole Account' USING ERRCODE = 'insufficient_privilege';
          END IF;
          SELECT coalesce(array_agg(id ORDER BY id), '{}') INTO v_scope
            FROM public.sub_accounts WHERE account_id = p_account_id;
        ELSIF p_principal_kind = 'operator' THEN
          SELECT coalesce(array_agg(s.id ORDER BY s.id), '{}') INTO v_scope FROM public.sub_accounts s
            WHERE s.account_id = p_account_id AND EXISTS (
              SELECT 1 FROM tenancy.operator_access o
              WHERE o.account_id = p_account_id AND o.operator_id = p_principal_id
                AND o.revoked_at IS NULL AND o.expires_at > now() AND s.id = ANY (o.sub_account_ids)
            );
        ELSE
          RAISE EXCEPTION 'Account scope needs a User whose reach it covers' USING ERRCODE = 'insufficient_privilege';
        END IF;
      ELSIF v_reach = 'all' THEN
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
