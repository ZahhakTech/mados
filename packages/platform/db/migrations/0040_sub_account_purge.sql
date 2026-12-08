-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE sub_accounts ADD COLUMN purged_at timestamptz;
CREATE INDEX sub_accounts_trash_due ON sub_accounts (deleted_at) WHERE deleted_at IS NOT NULL AND purged_at IS NULL;

CREATE FUNCTION tenancy.purge_deleted_sub_accounts(p_limit integer)
  RETURNS integer
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_tenant tenancy.tenant := tenancy.current();
  v_sub uuid;
  v_left integer;
  v_before integer;
  v_gone integer;
  v_pass integer;
  v_where text;
  t record;
BEGIN
  IF v_tenant.principal_kind IS DISTINCT FROM 'system' OR v_tenant.account_id IS NULL OR v_tenant.sub_account_id IS NOT NULL THEN
    RAISE EXCEPTION 'only the platform''s own jobs purge an Account''s trashed Sub-accounts, at its scope' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_limit IS NULL OR p_limit < 1 THEN
    RAISE EXCEPTION 'a purge names a batch size' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  v_left := p_limit;
  FOR v_sub IN
    SELECT id FROM public.sub_accounts
     WHERE account_id = v_tenant.account_id AND deleted_at IS NOT NULL AND deleted_at <= now() - interval '30 days' AND purged_at IS NULL
     ORDER BY deleted_at, id
  LOOP
    FOR v_pass IN 1..4 LOOP
      v_before := v_left;
      FOR t IN SELECT * FROM tenancy.purge_plan() LOOP
        IF t.rel = 'public.sub_accounts'::regclass THEN
          v_where := 'x.account_id = $1 AND x.id = $2';
        ELSIF EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = t.rel AND a.attname = 'sub_account_id' AND NOT a.attisdropped) THEN
          v_where := 'x.account_id = $1 AND x.sub_account_id = $2';
        ELSE
          CONTINUE;
        END IF;
        LOOP
          EXECUTE format('DELETE FROM %s d WHERE (d.tableoid, d.ctid) IN (SELECT x.tableoid, x.ctid FROM %s x WHERE %s%s LIMIT $3)',
            t.rel, t.rel, v_where, CASE WHEN t.deletable = '' THEN '' ELSE ' AND ' || t.deletable END)
            USING v_tenant.account_id, v_sub, v_left;
          GET DIAGNOSTICS v_gone = ROW_COUNT;
          v_left := v_left - v_gone;
          EXIT WHEN v_left <= 0 OR v_gone = 0 OR NOT t.self;
        END LOOP;
        EXIT WHEN v_left <= 0;
      END LOOP;
      EXIT WHEN v_left <= 0 OR v_left = v_before;
    END LOOP;
    EXIT WHEN v_left <= 0;
    UPDATE public.sub_accounts SET purged_at = now() WHERE account_id = v_tenant.account_id AND id = v_sub;
  END LOOP;
  RETURN p_limit - v_left;
END
$$;
REVOKE ALL ON FUNCTION tenancy.purge_deleted_sub_accounts(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tenancy.purge_deleted_sub_accounts(integer) TO mados_app;
