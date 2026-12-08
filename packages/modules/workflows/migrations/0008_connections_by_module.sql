-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION public.workflows_connection_add(p_id uuid, p_provider text, p_ref text, p_secret_id uuid) RETURNS uuid
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF NOT (permissions.caller_may('workflows', 'create') OR permissions.caller_may('workflows', 'edit') OR permissions.caller_may('workflows', 'manage-settings')) THEN
    RAISE EXCEPTION 'only a caller whose Role may make or edit workflows adds this connection' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN tenancy.provider_connection_add(p_id, p_provider, p_ref, p_secret_id);
END
$$;
REVOKE ALL ON FUNCTION public.workflows_connection_add(uuid, text, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.workflows_connection_add(uuid, text, text, uuid) TO mados_app;

CREATE FUNCTION public.workflows_connection_change(p_id uuid, p_secret_id uuid) RETURNS boolean
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF NOT (CASE WHEN p_secret_id IS NULL THEN permissions.caller_may('workflows', 'create') OR permissions.caller_may('workflows', 'edit') OR permissions.caller_may('workflows', 'manage-settings') ELSE permissions.caller_may('workflows', 'create') OR permissions.caller_may('workflows', 'edit') OR permissions.caller_may('workflows', 'manage-settings') END) THEN
    RAISE EXCEPTION 'only a caller whose Role may make or edit workflows changes this connection' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN tenancy.provider_connection_change(p_id, p_secret_id);
END
$$;
REVOKE ALL ON FUNCTION public.workflows_connection_change(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.workflows_connection_change(uuid, uuid) TO mados_app;
