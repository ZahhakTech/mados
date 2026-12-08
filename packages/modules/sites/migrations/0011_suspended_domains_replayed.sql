-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE OR REPLACE FUNCTION recovery.sites_apply(p_entry jsonb) RETURNS void
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_account uuid := (p_entry ->> 'accountId')::uuid;
  v_ref jsonb := coalesce(p_entry -> 'ref', '{}'::jsonb);
  v_at timestamptz := coalesce((p_entry ->> 'at')::timestamptz, now());
BEGIN
  IF v_ref ->> 'domainId' IS NULL THEN
    RETURN;
  END IF;
  CASE p_entry ->> 'eventType'
    WHEN 'sites.domain.removed' THEN
      UPDATE public.sites_domains
         SET status = 'removed', certificate = NULL, deleted_at = v_at, version = version + 1, updated_at = greatest(updated_at, v_at)
       WHERE account_id = v_account AND id = (v_ref ->> 'domainId')::uuid AND status <> 'removed';
    WHEN 'sites.domain.suspended' THEN
      UPDATE public.sites_domains
         SET status = 'suspended', suspended_reason = coalesce(nullif(v_ref ->> 'reason', ''), suspended_reason, 'Suspended after an abuse report.'),
             version = version + 1, updated_at = greatest(updated_at, v_at)
       WHERE account_id = v_account AND id = (v_ref ->> 'domainId')::uuid AND status IN ('pending', 'verified');
    ELSE
      NULL;
  END CASE;
END
$$;
REVOKE ALL ON FUNCTION recovery.sites_apply(jsonb) FROM PUBLIC;

INSERT INTO recovery.journal_types (event_type, kind, applier, why) VALUES
  ('sites.domain.suspended', 'revocation', 'recovery.sites_apply(jsonb)', 'A hostname suspended after an abuse report stays suspended: no restore lets it serve again.');
