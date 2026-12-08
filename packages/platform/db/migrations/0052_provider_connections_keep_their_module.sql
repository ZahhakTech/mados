-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE tenancy.provider_connections
  ADD COLUMN module text CHECK (module ~ '^[a-z][a-z0-9-]*(\.[a-z0-9-]+)?$' AND length(module) <= 64);

DROP FUNCTION tenancy.provider_connection_add(uuid, text, text, uuid);
DROP FUNCTION tenancy.provider_connection_change(uuid, uuid);

CREATE FUNCTION tenancy.provider_connection_add(p_id uuid, p_provider text, p_ref text, p_secret_id uuid, p_module text)
  RETURNS uuid
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_account uuid := tenancy.account_id();
  v_sub uuid := tenancy.sub_account_id();
BEGIN
  IF p_module IS NULL THEN
    RAISE EXCEPTION 'a provider connection is added by a module''s own gate' USING ERRCODE = 'insufficient_privilege';
  END IF;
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
    INSERT INTO tenancy.provider_connections (account_id, sub_account_id, id, provider, ref, secret_id, module)
      VALUES (v_account, v_sub, coalesce(p_id, gen_random_uuid()), p_provider, p_ref, p_secret_id, p_module)
      RETURNING id INTO p_id;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'this provider connection cannot be added' USING ERRCODE = 'insufficient_privilege';
  END;
  RETURN p_id;
END
$$;
REVOKE ALL ON FUNCTION tenancy.provider_connection_add(uuid, text, text, uuid, text) FROM PUBLIC;

CREATE FUNCTION tenancy.provider_connection_change(p_id uuid, p_secret_id uuid, p_module text)
  RETURNS boolean
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_account uuid := tenancy.account_id();
  v_old uuid;
  v_sub uuid;
  v_module text;
BEGIN
  PERFORM tenancy.provider_connection_writer(tenancy.sub_account_id());
  SELECT c.secret_id, c.sub_account_id, c.module INTO v_old, v_sub, v_module FROM tenancy.provider_connections c
    WHERE c.account_id = v_account AND c.id = p_id AND c.revoked_at IS NULL
      AND tenancy.provider_connection_writer(c.sub_account_id)
    FOR UPDATE;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  IF p_module IS NULL OR v_module IS DISTINCT FROM p_module THEN
    RAISE EXCEPTION 'provider connection % belongs to another module, which alone changes it', p_id USING ERRCODE = 'insufficient_privilege';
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
REVOKE ALL ON FUNCTION tenancy.provider_connection_change(uuid, uuid, text) FROM PUBLIC;
