-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION tenancy.purge_referrers(p_table regclass, p_sub_account_id uuid, p_account_id uuid, p_ids uuid[], p_depth integer)
  RETURNS void
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  k record;
  v_ids uuid[];
BEGIN
  IF cardinality(p_ids) = 0 THEN
    RETURN;
  END IF;
  IF p_depth > 12 THEN
    RAISE EXCEPTION 'rows pointing at % go deeper than a purge follows', p_table USING ERRCODE = 'foreign_key_violation';
  END IF;
  FOR k IN
    SELECT c.conrelid::regclass AS child, c.conname::text AS name, n.nspname::text AS schema, r.relname::text AS rel,
           (SELECT array_agg(a.attname::text ORDER BY x.n) FROM unnest(c.conkey) WITH ORDINALITY x(att, n)
              JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = x.att) AS cols,
           (SELECT a.attname::text FROM pg_attribute a WHERE a.attrelid = c.confrelid AND a.attnum = c.confkey[cardinality(c.confkey)]) AS refers_to,
           EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.conrelid AND a.attname = 'id' AND a.atttypid = 'uuid'::regtype AND NOT a.attisdropped) AS has_id,
           EXISTS (SELECT 1 FROM pg_constraint g WHERE g.contype = 'f' AND g.confrelid = c.conrelid AND g.confdeltype <> 'c') AS referred
    FROM pg_constraint c JOIN pg_class r ON r.oid = c.conrelid JOIN pg_namespace n ON n.oid = r.relnamespace
    WHERE c.contype = 'f' AND c.confrelid = p_table
      AND c.confdeltype <> 'c'
    ORDER BY c.conrelid::regclass::text, c.conname
  LOOP
    IF k.cols[1] IS DISTINCT FROM 'sub_account_id' OR k.cols[2] IS DISTINCT FROM 'account_id' OR k.refers_to IS DISTINCT FROM 'id' THEN
      RAISE EXCEPTION '%.% points at % in a way a purge does not follow', k.child, k.name, p_table USING ERRCODE = 'foreign_key_violation';
    END IF;
    IF tenancy.move_rule_of(k.schema, k.rel) = 'stays' THEN
      RAISE EXCEPTION '% keeps its rows with the Account, so a purge cannot take the rows of % they point at', k.child, p_table
        USING ERRCODE = 'foreign_key_violation';
    END IF;
    IF k.referred THEN
      IF NOT k.has_id THEN
        RAISE EXCEPTION 'rows point at %, which has no id a purge can follow', k.child USING ERRCODE = 'foreign_key_violation';
      END IF;
      EXECUTE format('SELECT coalesce(array_agg(id), ''{}'') FROM %s WHERE sub_account_id = $1 AND account_id = $2 AND %I = ANY ($3)', k.child, k.cols[cardinality(k.cols)])
        INTO v_ids USING p_sub_account_id, p_account_id, p_ids;
      PERFORM tenancy.purge_referrers(k.child, p_sub_account_id, p_account_id, v_ids, p_depth + 1);
    END IF;
    EXECUTE format('DELETE FROM %s WHERE sub_account_id = $1 AND account_id = $2 AND %I = ANY ($3)', k.child, k.cols[cardinality(k.cols)])
      USING p_sub_account_id, p_account_id, p_ids;
  END LOOP;
END
$$;
REVOKE ALL ON FUNCTION tenancy.purge_referrers(regclass, uuid, uuid, uuid[], integer) FROM PUBLIC;

CREATE FUNCTION tenancy.purge_records(p_sub_account_id uuid, p_account_id uuid, p_ids uuid[])
  RETURNS uuid[]
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_gone uuid[];
BEGIN
  PERFORM tenancy.purge_referrers('public.records'::regclass, p_sub_account_id, p_account_id, p_ids, 1);
  WITH gone AS (
    DELETE FROM public.records WHERE sub_account_id = p_sub_account_id AND account_id = p_account_id AND id = ANY (p_ids) RETURNING id
  ) SELECT coalesce(array_agg(id ORDER BY id), '{}') INTO v_gone FROM gone;
  RETURN v_gone;
END
$$;
REVOKE ALL ON FUNCTION tenancy.purge_records(uuid, uuid, uuid[]) FROM PUBLIC;

CREATE FUNCTION tenancy.purge_trash(p_before timestamptz, p_limit integer)
  RETURNS uuid[]
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_tenant tenancy.tenant := tenancy.current();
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
      AND r.deleted_at IS NOT NULL AND r.deleted_at < p_before
    ORDER BY r.deleted_at, r.id LIMIT p_limit FOR UPDATE) x;
  RETURN tenancy.purge_records(v_tenant.sub_account_id, v_tenant.account_id, v_ids);
END
$$;
REVOKE ALL ON FUNCTION tenancy.purge_trash(timestamptz, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tenancy.purge_trash(timestamptz, integer) TO mados_app;

CREATE FUNCTION tenancy.purge_closed_account(p_limit integer)
  RETURNS uuid[]
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_tenant tenancy.tenant := tenancy.current();
  v_sub uuid;
  v_ids uuid[];
  v_gone uuid[] := '{}';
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
  FOR v_sub IN SELECT id FROM public.sub_accounts WHERE account_id = v_tenant.account_id ORDER BY id LOOP
    EXIT WHEN cardinality(v_gone) >= p_limit;
    SELECT coalesce(array_agg(id), '{}') INTO v_ids FROM (
      SELECT r.id FROM public.records r WHERE r.sub_account_id = v_sub AND r.account_id = v_tenant.account_id
      ORDER BY r.id LIMIT p_limit - cardinality(v_gone) FOR UPDATE) x;
    v_gone := v_gone || tenancy.purge_records(v_sub, v_tenant.account_id, v_ids);
  END LOOP;
  RETURN v_gone;
END
$$;
REVOKE ALL ON FUNCTION tenancy.purge_closed_account(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tenancy.purge_closed_account(integer) TO mados_app;
