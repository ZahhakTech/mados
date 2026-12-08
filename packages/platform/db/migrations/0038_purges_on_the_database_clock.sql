-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE accounts ADD COLUMN purged_at timestamptz;

CREATE INDEX records_trash_due ON records (deleted_at) WHERE deleted_at IS NOT NULL;

CREATE OR REPLACE FUNCTION tenancy.purge_trash(p_before timestamptz, p_limit integer)
  RETURNS uuid[]
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_tenant tenancy.tenant := tenancy.current();
  v_before timestamptz := least(p_before, now() - interval '30 days');
  v_ids uuid[];
BEGIN
  IF v_tenant.principal_kind IS DISTINCT FROM 'system' OR v_tenant.sub_account_id IS NULL THEN
    RAISE EXCEPTION 'only the platform''s own jobs purge a Sub-account''s trash, in that Sub-account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_before IS NULL OR p_limit IS NULL OR p_limit < 1 THEN
    RAISE EXCEPTION 'a trash purge names a time and a batch size' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT coalesce(array_agg(id), '{}') INTO v_ids FROM (
    SELECT r.id FROM public.records r
    WHERE r.sub_account_id = v_tenant.sub_account_id AND r.account_id = v_tenant.account_id
      AND r.deleted_at IS NOT NULL AND r.deleted_at < v_before
    ORDER BY r.deleted_at, r.id LIMIT p_limit FOR UPDATE) x;
  RETURN tenancy.purge_records(v_tenant.sub_account_id, v_tenant.account_id, v_ids);
END
$$;

CREATE OR REPLACE FUNCTION tenancy.purge_closed_account(p_limit integer)
  RETURNS integer
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_tenant tenancy.tenant := tenancy.current();
  v_subs uuid[];
  v_left integer;
  v_before integer;
  v_gone integer;
  v_pass integer;
  t record;
BEGIN
  IF v_tenant.principal_kind IS DISTINCT FROM 'system' OR v_tenant.account_id IS NULL OR v_tenant.sub_account_id IS NOT NULL THEN
    RAISE EXCEPTION 'only the platform''s own jobs purge an Account, at its scope' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_limit IS NULL OR p_limit < 1 THEN
    RAISE EXCEPTION 'an Account purge names a batch size' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.accounts WHERE id = v_tenant.account_id AND closed_at IS NOT NULL) THEN
    RAISE EXCEPTION 'Account % is not closed, so it is not purged', v_tenant.account_id USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.accounts WHERE id = v_tenant.account_id AND closed_at <= now() - interval '30 days') THEN
    RAISE EXCEPTION 'Account % closed less than 30 days ago, so it can still be reopened and is not purged', v_tenant.account_id USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT coalesce(array_agg(id), '{}') INTO v_subs FROM public.sub_accounts WHERE account_id = v_tenant.account_id;
  v_left := p_limit;
  FOR v_pass IN 1..4 LOOP
    v_before := v_left;
    FOR t IN SELECT * FROM tenancy.purge_plan() LOOP
      LOOP
        EXECUTE format(
          'DELETE FROM %s d WHERE (d.tableoid, d.ctid) IN (SELECT x.tableoid, x.ctid FROM %s x WHERE x.account_id = $1%s%s LIMIT $3)',
          t.rel, t.rel, CASE WHEN t.scoped THEN ' AND x.sub_account_id = ANY ($2)' ELSE '' END, CASE WHEN t.deletable = '' THEN '' ELSE ' AND ' || t.deletable END)
          USING v_tenant.account_id, v_subs, v_left;
        GET DIAGNOSTICS v_gone = ROW_COUNT;
        v_left := v_left - v_gone;
        EXIT WHEN v_left <= 0 OR v_gone = 0 OR NOT t.self;
      END LOOP;
      EXIT WHEN v_left <= 0;
    END LOOP;
    EXIT WHEN v_left <= 0 OR v_left = v_before;
  END LOOP;
  IF v_left > 0 THEN
    UPDATE public.accounts SET purged_at = coalesce(purged_at, now()) WHERE id = v_tenant.account_id;
  END IF;
  RETURN p_limit - v_left;
END
$$;
