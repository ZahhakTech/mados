-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE OR REPLACE FUNCTION public.wallet_connection_add(p_id uuid, p_provider text, p_ref text, p_secret_id uuid) RETURNS uuid
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF NOT (permissions.caller_runs_tool_of('billing') OR (permissions.caller_may('billing', 'manage-settings') OR permissions.caller_may('billing', 'create'))) THEN
    RAISE EXCEPTION 'only a caller whose Role may manage or top up the Wallet adds this connection' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN tenancy.provider_connection_add(p_id, p_provider, p_ref, p_secret_id, 'wallet');
END
$$;

CREATE OR REPLACE FUNCTION public.wallet_connection_change(p_id uuid, p_secret_id uuid) RETURNS boolean
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF NOT (permissions.caller_runs_tool_of('billing') OR (permissions.caller_may('billing', 'manage-settings') OR permissions.caller_may('billing', 'create'))) THEN
    RAISE EXCEPTION 'only a caller whose Role may manage or top up the Wallet changes this connection' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN tenancy.provider_connection_change(p_id, p_secret_id, 'wallet');
END
$$;
