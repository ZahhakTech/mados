-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE OR REPLACE FUNCTION public.conversations_connection_add(p_id uuid, p_provider text, p_ref text, p_secret_id uuid) RETURNS uuid
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF NOT (permissions.caller_runs_tool_of('conversations') OR (permissions.caller_may('conversations', 'manage-settings') OR (tenancy.current()).principal_kind = 'provider')) THEN
    RAISE EXCEPTION 'only a caller whose Role may manage Channel accounts, or the carriers own signed event adds this connection' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN tenancy.provider_connection_add(p_id, p_provider, p_ref, p_secret_id, 'conversations');
END
$$;

CREATE OR REPLACE FUNCTION public.conversations_connection_change(p_id uuid, p_secret_id uuid) RETURNS boolean
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF NOT (permissions.caller_runs_tool_of('conversations') OR (permissions.caller_may('conversations', 'manage-settings') OR (tenancy.current()).principal_kind = 'provider')) THEN
    RAISE EXCEPTION 'only a caller whose Role may manage Channel accounts, or the carriers own signed event changes this connection' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN tenancy.provider_connection_change(p_id, p_secret_id, 'conversations');
END
$$;
