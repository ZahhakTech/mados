-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION recovery.sites_apply(p_entry jsonb) RETURNS void
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_account uuid := (p_entry ->> 'accountId')::uuid;
  v_ref jsonb := coalesce(p_entry -> 'ref', '{}'::jsonb);
  v_at timestamptz := coalesce((p_entry ->> 'at')::timestamptz, now());
BEGIN
  IF p_entry ->> 'eventType' = 'sites.domain.removed' AND v_ref ->> 'domainId' IS NOT NULL THEN
    UPDATE public.sites_domains
       SET status = 'removed', certificate = NULL, deleted_at = v_at, version = version + 1, updated_at = greatest(updated_at, v_at)
     WHERE account_id = v_account AND id = (v_ref ->> 'domainId')::uuid AND status <> 'removed';
  END IF;
END
$$;
REVOKE ALL ON FUNCTION recovery.sites_apply(jsonb) FROM PUBLIC;

UPDATE recovery.journal_types SET applier = 'recovery.sites_apply(jsonb)'::regprocedure WHERE event_type = 'sites.domain.removed';
