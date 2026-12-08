-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION permissions.records_touched(p_ids uuid[]) RETURNS SETOF uuid
  LANGUAGE plpgsql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_sub uuid := tenancy.sub_account_id();
  v_account uuid := tenancy.account_id();
  v_query text;
BEGIN
  IF p_ids IS NULL OR cardinality(p_ids) = 0 OR v_sub IS NULL THEN
    RETURN;
  END IF;
  SELECT string_agg(
           format('SELECT %I AS r FROM %I.%I WHERE sub_account_id = $2 AND account_id = $3 AND id = ANY ($1) AND %I IS NOT NULL', c.col, c.nsp, c.rel, c.col),
           ' UNION ')
    INTO v_query
  FROM (
    SELECT DISTINCT n.nspname::text AS nsp, cl.relname::text AS rel, a.attname::text AS col
    FROM pg_class cl
    JOIN pg_namespace n ON n.oid = cl.relnamespace
    JOIN pg_attribute a ON a.attrelid = cl.oid AND a.attnum > 0 AND NOT a.attisdropped AND a.atttypid = 'uuid'::regtype
    WHERE cl.relkind IN ('r', 'p') AND NOT cl.relispartition
      AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\_%'
      AND has_table_privilege(cl.oid, 'SELECT')
      AND (SELECT count(*) FROM pg_attribute k
           WHERE k.attrelid = cl.oid AND NOT k.attisdropped AND k.attname IN ('id', 'sub_account_id', 'account_id') AND k.atttypid = 'uuid'::regtype
             AND has_column_privilege(cl.oid, k.attnum, 'SELECT')) = 3
      AND has_column_privilege(cl.oid, a.attnum, 'SELECT')
      AND (
        (a.attname IN ('contact_id', 'record_id') AND cl.oid <> 'public.records'::regclass)
        OR EXISTS (
          SELECT 1 FROM pg_constraint con, LATERAL unnest(con.conkey, con.confkey) AS k(own, other)
          WHERE con.conrelid = cl.oid AND con.contype = 'f' AND con.confrelid = 'public.records'::regclass
            AND k.own = a.attnum
            AND k.other = (SELECT r.attnum FROM pg_attribute r WHERE r.attrelid = 'public.records'::regclass AND r.attname = 'id')
        )
      )
  ) c;
  RETURN QUERY EXECUTE
    'SELECT id FROM public.records WHERE sub_account_id = $2 AND account_id = $3 AND id = ANY ($1)'
    || coalesce(' UNION ' || v_query, '')
    USING p_ids, v_sub, v_account;
END
$$;
REVOKE ALL ON FUNCTION permissions.records_touched(uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION permissions.records_touched(uuid[]) TO mados_app;
