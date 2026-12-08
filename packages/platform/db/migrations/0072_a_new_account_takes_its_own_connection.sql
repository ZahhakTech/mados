-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE OR REPLACE FUNCTION tenancy.provider_connection_add(p_id uuid, p_provider text, p_ref text, p_secret_id uuid, p_module text)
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
  IF v_account IS NOT NULL AND v_sub IS NULL AND tenancy.created_account() IS NOT DISTINCT FROM v_account AND p_ref = 'platform:' || v_account::text THEN
    NULL;
  ELSIF NOT (v_account IS NOT NULL AND v_sub IS NOT NULL AND tenancy.principal_kind() = 'system')
     AND NOT tenancy.provider_connection_writer(v_sub) THEN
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
