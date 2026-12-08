-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION tenancy.sub_account_live(p_account_id uuid, p_sub_account_id uuid) RETURNS boolean
  LANGUAGE sql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT EXISTS (
      SELECT 1 FROM public.sub_accounts s
       WHERE s.account_id = p_account_id AND s.id = p_sub_account_id AND s.deleted_at IS NULL)
  $$;
REVOKE ALL ON FUNCTION tenancy.sub_account_live(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tenancy.sub_account_live(uuid, uuid) TO mados_app;
