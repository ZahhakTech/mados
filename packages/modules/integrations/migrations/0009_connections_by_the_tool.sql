-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE OR REPLACE FUNCTION public.integrations_connection_add(p_id uuid, p_provider text, p_ref text, p_secret_id uuid) RETURNS uuid
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF NOT (permissions.caller_runs_tool_of('integrations')) THEN
    RAISE EXCEPTION 'only a call that runs an integrations tool its caller may take adds this connection' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN tenancy.provider_connection_add(p_id, p_provider, p_ref, p_secret_id, 'integrations');
END
$$;

CREATE OR REPLACE FUNCTION public.integrations_connection_change(p_id uuid, p_secret_id uuid) RETURNS boolean
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
BEGIN
  IF NOT (permissions.caller_runs_tool_of('integrations') OR (p_secret_id IS NULL AND t.principal_kind = 'workflow' AND EXISTS (
        SELECT 1 FROM tenancy.provider_connections c
         WHERE c.account_id = t.account_id AND c.id = p_id AND c.provider = 'slack' AND c.module = 'integrations' AND c.revoked_at IS NULL
           AND c.sub_account_id = ANY (t.sub_account_ids)
           AND EXISTS (SELECT 1 FROM public.slack_connections s
                        WHERE s.sub_account_id = c.sub_account_id AND s.account_id = c.account_id AND s.workspace = c.ref AND s.status = 'revoked')
           AND NOT EXISTS (SELECT 1 FROM public.slack_connections s
                            WHERE s.sub_account_id = c.sub_account_id AND s.account_id = c.account_id AND s.workspace = c.ref AND s.status = 'connected')))) THEN
    RAISE EXCEPTION 'only a call that runs an integrations tool its caller may take, or a workflow taking a revoked connection away, changes this connection' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN tenancy.provider_connection_change(p_id, p_secret_id, 'integrations');
END
$$;
