-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE tenancy.operator_access (
  account_id uuid NOT NULL REFERENCES public.accounts (id),
  id uuid NOT NULL,
  operator_id text NOT NULL CHECK (operator_id <> '' AND length(operator_id) <= 200),
  sub_account_ids uuid[] NOT NULL CHECK (array_position(sub_account_ids, NULL) IS NULL),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  PRIMARY KEY (account_id, id)
);
CREATE INDEX operator_access_operator ON tenancy.operator_access (account_id, operator_id);

ALTER TABLE tenancy.operator_access ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenancy.operator_access FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON tenancy.operator_access TO mados_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON tenancy.operator_access FROM PUBLIC;

CREATE FUNCTION tenancy.operator_access_put(p_id uuid, p_operator_id text, p_sub_account_ids uuid[], p_expires_at timestamptz, p_revoked boolean)
  RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_account uuid := tenancy.account_id();
BEGIN
  IF v_account IS NULL OR tenancy.principal_kind() <> 'user' THEN
    RAISE EXCEPTION 'only a User decides on an Operator''s access, inside a tenant transaction' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT (p_sub_account_ids <@ tenancy.sub_account_ids()) THEN
    RAISE EXCEPTION 'the access names a Sub-account outside this transaction''s scope' USING ERRCODE = 'insufficient_privilege';
  END IF;
  INSERT INTO tenancy.operator_access AS o (account_id, id, operator_id, sub_account_ids, expires_at, revoked_at)
    VALUES (v_account, p_id, p_operator_id, p_sub_account_ids, p_expires_at, CASE WHEN p_revoked THEN now() END)
    ON CONFLICT (account_id, id) DO UPDATE
      SET expires_at = excluded.expires_at,
          revoked_at = CASE WHEN p_revoked THEN coalesce(o.revoked_at, now()) END
      WHERE o.operator_id = excluded.operator_id AND o.sub_account_ids = excluded.sub_account_ids;
END
$$;
REVOKE ALL ON FUNCTION tenancy.operator_access_put(uuid, text, uuid[], timestamptz, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tenancy.operator_access_put(uuid, text, uuid[], timestamptz, boolean) TO mados_app;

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
      v_scope := ARRAY[p_sub_account_id];
    ELSE
      IF v_user_id IS NULL THEN
        IF p_principal_kind = 'visitor' AND p_principal_id LIKE 'host:%' AND p_on_behalf_of IS NULL THEN
          v_scope := '{}';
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
