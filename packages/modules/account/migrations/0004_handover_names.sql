-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION public.account_handover_names(p_ids uuid[])
  RETURNS TABLE (id uuid, sub_account_name text, from_account_name text, to_account_name text)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
  SELECT h.id, s.name, f.name, t.name
    FROM public.handovers h
    LEFT JOIN public.sub_accounts s ON s.id = h.client_id
    LEFT JOIN public.accounts f ON f.id = h.from_account_id
    LEFT JOIN public.accounts t ON t.id = h.to_account_id
   WHERE h.account_id = tenancy.account_id() AND h.id = ANY (p_ids)
$$;

REVOKE ALL ON FUNCTION public.account_handover_names(uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.account_handover_names(uuid[]) TO mados_app;
