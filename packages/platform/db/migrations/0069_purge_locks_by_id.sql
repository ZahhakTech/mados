-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE OR REPLACE FUNCTION tenancy.purge_trash(p_before timestamptz, p_limit integer)
  RETURNS uuid[]
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_tenant tenancy.tenant := tenancy.current();
  v_before timestamptz := least(p_before, now() - interval '30 days');
  v_due uuid[];
  v_ids uuid[];
BEGIN
  IF v_tenant.principal_kind IS DISTINCT FROM 'system' OR v_tenant.sub_account_id IS NULL THEN
    RAISE EXCEPTION 'only the platform''s own jobs purge a Sub-account''s trash, in that Sub-account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_before IS NULL OR p_limit IS NULL OR p_limit < 1 THEN
    RAISE EXCEPTION 'a trash purge names a time and a batch size' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT coalesce(array_agg(id), '{}') INTO v_due FROM (
    SELECT r.id FROM public.records r
    WHERE r.sub_account_id = v_tenant.sub_account_id AND r.account_id = v_tenant.account_id
      AND r.deleted_at IS NOT NULL AND r.deleted_at < v_before
    ORDER BY r.deleted_at, r.id LIMIT p_limit) x;
  SELECT coalesce(array_agg(id), '{}') INTO v_ids FROM (
    SELECT r.id FROM public.records r
    WHERE r.sub_account_id = v_tenant.sub_account_id AND r.account_id = v_tenant.account_id
      AND r.id = ANY (v_due)
      AND r.deleted_at IS NOT NULL AND r.deleted_at < v_before
    ORDER BY r.id FOR UPDATE) x;
  RETURN tenancy.purge_records(v_tenant.sub_account_id, v_tenant.account_id, v_ids);
END
$$;
