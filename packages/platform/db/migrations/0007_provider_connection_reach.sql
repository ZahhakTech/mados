-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE tenancy.provider_connections ADD COLUMN secrets_changed_at timestamptz NOT NULL DEFAULT now();

CREATE FUNCTION tenancy.reaches_whole_account() RETURNS boolean
  LANGUAGE plpgsql STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_user text := CASE WHEN tenancy.principal_kind() = 'user' THEN tenancy.principal_id() ELSE tenancy.on_behalf_of() END;
BEGIN
  IF v_user IS NULL OR v_user !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RETURN false;
  END IF;
  RETURN EXISTS (
    SELECT 1 FROM public.users u
    WHERE u.account_id = tenancy.account_id() AND u.id = v_user::uuid AND u.deactivated_at IS NULL AND u.reach = 'all'
  );
END
$$;
REVOKE ALL ON FUNCTION tenancy.reaches_whole_account() FROM PUBLIC;

CREATE OR REPLACE FUNCTION tenancy.provider_connection(p_provider text, p_ref text)
  RETURNS TABLE (id uuid, account_id uuid, sub_account_id uuid, secrets text[])
  LANGUAGE sql STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT c.id, c.account_id, c.sub_account_id,
           CASE WHEN c.secrets_changed_at > now() - interval '7 days' THEN c.secrets ELSE c.secrets[1:1] END
    FROM tenancy.provider_connections c
    WHERE c.provider = p_provider AND c.ref = p_ref AND c.revoked_at IS NULL
  $$;

CREATE OR REPLACE FUNCTION tenancy.provider_connection_add(p_id uuid, p_provider text, p_ref text, p_secrets text[])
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
  IF tenancy.sub_account_id() IS NULL AND NOT tenancy.reaches_whole_account() THEN
    RAISE EXCEPTION 'an Account-level provider connection needs a User who reaches every Sub-account'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  BEGIN
    INSERT INTO tenancy.provider_connections (account_id, sub_account_id, id, provider, ref, secrets)
      VALUES (v_account, tenancy.sub_account_id(), coalesce(p_id, gen_random_uuid()), p_provider, p_ref, p_secrets)
      RETURNING id INTO p_id;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'this provider connection cannot be added' USING ERRCODE = 'insufficient_privilege';
  END;
  RETURN p_id;
END
$$;

CREATE OR REPLACE FUNCTION tenancy.provider_connection_change(p_id uuid, p_secrets text[])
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
        secrets_changed_at = CASE WHEN p_secrets IS NOT NULL AND p_secrets IS DISTINCT FROM c.secrets THEN now() ELSE c.secrets_changed_at END,
        revoked_at = CASE WHEN p_secrets IS NULL THEN now() ELSE NULL END
    WHERE c.account_id = v_account AND c.id = p_id AND c.revoked_at IS NULL
      AND (c.sub_account_id = ANY (tenancy.sub_account_ids())
           OR (c.sub_account_id IS NULL AND tenancy.sub_account_id() IS NULL AND tenancy.reaches_whole_account()));
  RETURN FOUND;
END
$$;
