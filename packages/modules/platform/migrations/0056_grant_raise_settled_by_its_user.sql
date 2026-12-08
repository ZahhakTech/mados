-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE OR REPLACE FUNCTION public.platform_grant_spend_raise_settle(p_grant text, p_approval uuid, p_counted bigint) RETURNS void
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
BEGIN
  IF t.account_id IS NULL OR t.principal_kind IS NULL OR p_grant IS NULL OR p_approval IS NULL OR p_counted IS NULL THEN
    RAISE EXCEPTION 'a raise of a Grant''s cap is settled inside a tenant transaction, for a Grant, an approval and what its call counted' USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE public.platform_grant_spends s
     SET amount_micros = greatest(p_counted, 0)
   WHERE s.account_id = t.account_id AND s.grant_id = p_grant AND s.key = 'approval:' || p_approval::text AND s.kind = 'raise'
     AND s.amount_micros > greatest(p_counted, 0)
     AND (t.principal_kind NOT IN ('connected-assistant', 'in-app-assistant', 'routine', 'workflow-ai-step') OR p_grant = t.principal_id)
     AND EXISTS (
       SELECT 1 FROM public.approvals a
        WHERE a.account_id = t.account_id AND a.id = p_approval AND a.status = 'used'
          AND a.principal_kind = t.principal_kind AND a.principal_id = t.principal_id
     );
END
$$;
