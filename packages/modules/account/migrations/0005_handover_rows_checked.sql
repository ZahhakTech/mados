-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

REVOKE INSERT, UPDATE ON handovers FROM mados_app;
GRANT UPDATE (version) ON handovers TO mados_app;

CREATE OR REPLACE FUNCTION public.account_handover_names(p_ids uuid[])
  RETURNS TABLE (id uuid, sub_account_name text, from_account_name text, to_account_name text)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
  SELECT h.id, s.name, f.name, t.name
    FROM public.handovers h
    JOIN public.handovers twin
      ON twin.id = h.id
     AND twin.account_id = CASE WHEN h.account_id = h.from_account_id THEN h.to_account_id ELSE h.from_account_id END
     AND twin.client_id = h.client_id
     AND twin.from_account_id = h.from_account_id
     AND twin.to_account_id = h.to_account_id
    JOIN public.sub_accounts s ON s.id = h.client_id AND s.account_id IN (h.from_account_id, h.to_account_id)
    JOIN public.accounts f ON f.id = h.from_account_id
    JOIN public.accounts t ON t.id = h.to_account_id
   WHERE h.account_id = tenancy.account_id() AND h.from_account_id <> h.to_account_id AND h.id = ANY (p_ids)
$$;
