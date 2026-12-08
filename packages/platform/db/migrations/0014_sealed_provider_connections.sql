-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE tenancy.provider_connections ADD COLUMN secret_id uuid;
ALTER TABLE tenancy.provider_connections
  ADD CONSTRAINT provider_connections_secret FOREIGN KEY (account_id, secret_id) REFERENCES secrets.secrets (account_id, id),
  ADD CONSTRAINT provider_connections_secret_place FOREIGN KEY (sub_account_id, account_id, secret_id) REFERENCES secrets.secrets (sub_account_id, account_id, id);
CREATE UNIQUE INDEX provider_connections_one_secret ON tenancy.provider_connections (account_id, secret_id);

INSERT INTO secrets.unsealed (relation, column_name, account_id, sub_account_id, row_id, purpose, plaintext)
  SELECT 'tenancy.provider_connections', 'secret_id', account_id, sub_account_id, id, 'tenancy.provider-connection', to_jsonb(secrets)::text
  FROM tenancy.provider_connections WHERE revoked_at IS NULL;

DROP FUNCTION tenancy.provider_connection(text, text);
DROP FUNCTION tenancy.provider_connection_add(uuid, text, text, text[]);
DROP FUNCTION tenancy.provider_connection_change(uuid, text[]);
ALTER TABLE tenancy.provider_connections DROP COLUMN secrets;
ALTER TABLE tenancy.provider_connections
  ADD CONSTRAINT provider_connections_live_secret CHECK (revoked_at IS NOT NULL OR secret_id IS NOT NULL) NOT VALID;

CREATE FUNCTION tenancy.provider_connection(p_provider text, p_ref text)
  RETURNS TABLE (id uuid, account_id uuid, sub_account_id uuid, secret_id uuid, purpose text, sealed bytea,
                 data_key_id uuid, data_key_sub_account_id uuid, wraps jsonb, older_valid boolean)
  LANGUAGE sql STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT c.id, c.account_id, c.sub_account_id, s.id, s.purpose, s.sealed, k.id, k.sub_account_id, k.wraps,
           c.secrets_changed_at > now() - interval '7 days'
    FROM tenancy.provider_connections c
    JOIN secrets.secrets s ON s.account_id = c.account_id AND s.id = c.secret_id
    JOIN secrets.data_keys k ON k.account_id = s.account_id AND k.id = s.data_key_id
    WHERE c.provider = p_provider AND c.ref = p_ref AND c.revoked_at IS NULL
  $$;
REVOKE ALL ON FUNCTION tenancy.provider_connection(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tenancy.provider_connection(text, text) TO mados_app;

CREATE FUNCTION tenancy.provider_connection_writer(p_sub_account_id uuid) RETURNS boolean
  LANGUAGE plpgsql STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_kind text := tenancy.principal_kind();
BEGIN
  IF tenancy.account_id() IS NULL THEN
    RAISE EXCEPTION 'a provider connection is changed inside a tenant transaction' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF v_kind IN ('provider', 'visitor', 'system') THEN
    RAISE EXCEPTION 'a % may not change a provider connection', v_kind USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN coalesce(p_sub_account_id = ANY (tenancy.sub_account_ids()), false)
      OR (p_sub_account_id IS NULL AND tenancy.sub_account_id() IS NULL AND tenancy.reaches_whole_account());
END
$$;
REVOKE ALL ON FUNCTION tenancy.provider_connection_writer(uuid) FROM PUBLIC;

CREATE FUNCTION tenancy.provider_connection_add(p_id uuid, p_provider text, p_ref text, p_secret_id uuid)
  RETURNS uuid
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_account uuid := tenancy.account_id();
  v_sub uuid := tenancy.sub_account_id();
BEGIN
  IF NOT tenancy.provider_connection_writer(v_sub) THEN
    RAISE EXCEPTION 'an Account-level provider connection needs a User who reaches every Sub-account'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM secrets.secrets s
    WHERE s.account_id = v_account AND s.id = p_secret_id AND s.sub_account_id IS NOT DISTINCT FROM v_sub
      AND s.purpose = 'tenancy.provider-connection'
  ) THEN
    RAISE EXCEPTION 'a provider connection needs its sealed secrets at its own scope' USING ERRCODE = 'insufficient_privilege';
  END IF;
  BEGIN
    INSERT INTO tenancy.provider_connections (account_id, sub_account_id, id, provider, ref, secret_id)
      VALUES (v_account, v_sub, coalesce(p_id, gen_random_uuid()), p_provider, p_ref, p_secret_id)
      RETURNING id INTO p_id;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'this provider connection cannot be added' USING ERRCODE = 'insufficient_privilege';
  END;
  RETURN p_id;
END
$$;
REVOKE ALL ON FUNCTION tenancy.provider_connection_add(uuid, text, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tenancy.provider_connection_add(uuid, text, text, uuid) TO mados_app;

CREATE FUNCTION tenancy.provider_connection_current(p_id uuid)
  RETURNS TABLE (id uuid, account_id uuid, sub_account_id uuid, secret_id uuid, purpose text, sealed bytea,
                 data_key_id uuid, data_key_sub_account_id uuid, wraps jsonb)
  LANGUAGE plpgsql STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  PERFORM tenancy.provider_connection_writer(tenancy.sub_account_id());
  RETURN QUERY
    SELECT c.id, c.account_id, c.sub_account_id, s.id, s.purpose, s.sealed, k.id, k.sub_account_id, k.wraps
    FROM tenancy.provider_connections c
    JOIN secrets.secrets s ON s.account_id = c.account_id AND s.id = c.secret_id
    JOIN secrets.data_keys k ON k.account_id = s.account_id AND k.id = s.data_key_id
    WHERE c.account_id = tenancy.account_id() AND c.id = p_id AND c.revoked_at IS NULL
      AND tenancy.provider_connection_writer(c.sub_account_id);
END
$$;
REVOKE ALL ON FUNCTION tenancy.provider_connection_current(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tenancy.provider_connection_current(uuid) TO mados_app;

CREATE FUNCTION tenancy.provider_connection_change(p_id uuid, p_secret_id uuid)
  RETURNS boolean
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_account uuid := tenancy.account_id();
  v_old uuid;
  v_sub uuid;
BEGIN
  PERFORM tenancy.provider_connection_writer(tenancy.sub_account_id());
  SELECT c.secret_id, c.sub_account_id INTO v_old, v_sub FROM tenancy.provider_connections c
    WHERE c.account_id = v_account AND c.id = p_id AND c.revoked_at IS NULL
      AND tenancy.provider_connection_writer(c.sub_account_id)
    FOR UPDATE;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  IF p_secret_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM secrets.secrets s
    WHERE s.account_id = v_account AND s.id = p_secret_id AND s.sub_account_id IS NOT DISTINCT FROM v_sub
      AND s.purpose = 'tenancy.provider-connection'
  ) THEN
    RAISE EXCEPTION 'a provider connection needs its sealed secrets at its own scope' USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE tenancy.provider_connections c
    SET secret_id = p_secret_id,
        secrets_changed_at = CASE WHEN p_secret_id IS NOT NULL THEN now() ELSE c.secrets_changed_at END,
        revoked_at = CASE WHEN p_secret_id IS NULL THEN now() ELSE NULL END
    WHERE c.account_id = v_account AND c.id = p_id;
  DELETE FROM secrets.secrets s WHERE s.account_id = v_account AND s.id = v_old AND v_old IS DISTINCT FROM p_secret_id;
  RETURN true;
END
$$;
REVOKE ALL ON FUNCTION tenancy.provider_connection_change(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tenancy.provider_connection_change(uuid, uuid) TO mados_app;
