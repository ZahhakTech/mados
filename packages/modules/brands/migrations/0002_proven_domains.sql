-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

DROP INDEX brand_domains_one_live_host;
CREATE UNIQUE INDEX brand_domains_one_proven_host ON brand_domains (host) WHERE removed_at IS NULL AND status = 'verified';
CREATE UNIQUE INDEX brand_domains_one_live_host_per_account ON brand_domains (account_id, host) WHERE removed_at IS NULL;

CREATE FUNCTION public.brand_host_proven_elsewhere(p_host text) RETURNS boolean
  LANGUAGE sql STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT EXISTS (
      SELECT 1 FROM public.brand_domains d
       WHERE d.host = p_host AND d.removed_at IS NULL AND d.status = 'verified' AND d.account_id IS DISTINCT FROM tenancy.account_id())
  $$;
REVOKE ALL ON FUNCTION public.brand_host_proven_elsewhere(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.brand_host_proven_elsewhere(text) TO mados_app;
