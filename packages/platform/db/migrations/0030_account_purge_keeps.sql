-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE tenancy.purge_keeps (
  relation text PRIMARY KEY CHECK (relation ~ '^[a-z_][a-z0-9_]*\.([a-z_][a-z0-9_]*|\*)$'),
  rows text CHECK (rows IS NULL OR btrim(rows) <> ''),
  why text NOT NULL CHECK (btrim(why) <> '')
);
ALTER TABLE tenancy.purge_keeps ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenancy.purge_keeps FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON tenancy.purge_keeps TO mados_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON tenancy.purge_keeps FROM PUBLIC;

CREATE FUNCTION tenancy.purge_plan()
  RETURNS TABLE (rel regclass, scoped boolean, self boolean, deletable text)
  LANGUAGE plpgsql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t record;
BEGIN
  FOR t IN
    WITH RECURSIVE tenant AS (
      SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p') AND NOT c.relispartition AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'drizzle')
        AND pg_get_userbyid(c.relowner) = current_user
        AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'account_id' AND NOT a.attisdropped)
        AND NOT EXISTS (SELECT 1 FROM tenancy.purge_keeps k WHERE k.rows IS NULL AND k.relation IN (n.nspname || '.' || c.relname, n.nspname || '.*'))
    ), edge AS (
      SELECT DISTINCT k.conrelid AS child, k.confrelid AS parent FROM pg_constraint k
      WHERE k.contype = 'f' AND k.conparentid = 0 AND k.conrelid <> k.confrelid
        AND k.conrelid IN (SELECT oid FROM tenant) AND k.confrelid IN (SELECT oid FROM tenant)
    ), walk (rel, depth) AS (
      SELECT oid, 0 FROM tenant
      UNION
      SELECT e.parent, w.depth + 1 FROM walk w JOIN edge e ON e.child = w.rel WHERE w.depth < 64
    )
    SELECT w.rel AS oid, max(w.depth) AS depth FROM walk w GROUP BY w.rel ORDER BY max(w.depth), w.rel::regclass::text
  LOOP
    IF t.depth >= 64 THEN
      RAISE EXCEPTION 'tables holding account_id point at each other in a circle through %, so a purge cannot order them', t.oid::regclass
        USING ERRCODE = 'foreign_key_violation';
    END IF;
    rel := t.oid::regclass;
    scoped := EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = t.oid AND a.attname = 'sub_account_id' AND a.attnotnull AND NOT a.attisdropped);
    self := EXISTS (SELECT 1 FROM pg_constraint k WHERE k.contype = 'f' AND k.conparentid = 0 AND k.conrelid = t.oid AND k.confrelid = t.oid);
    deletable := concat_ws(' AND ',
      (SELECT 'NOT (' || k.rows || ')' FROM tenancy.purge_keeps k JOIN pg_class c ON c.oid = t.oid JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE k.rows IS NOT NULL AND k.relation = n.nspname || '.' || c.relname),
      (SELECT string_agg(format('NOT EXISTS (SELECT 1 FROM %s r WHERE %s)', k.conrelid::regclass,
                (SELECT string_agg(format('r.%I = x.%I', ca.attname, pa.attname), ' AND ' ORDER BY u.n)
                   FROM unnest(k.conkey, k.confkey) WITH ORDINALITY u(ck, pk, n)
                   JOIN pg_attribute ca ON ca.attrelid = k.conrelid AND ca.attnum = u.ck
                   JOIN pg_attribute pa ON pa.attrelid = k.confrelid AND pa.attnum = u.pk)), ' AND ' ORDER BY k.conname)
         FROM pg_constraint k WHERE k.contype = 'f' AND k.conparentid = 0 AND k.confrelid = t.oid));
    RETURN NEXT;
  END LOOP;
END
$$;
REVOKE ALL ON FUNCTION tenancy.purge_plan() FROM PUBLIC;

DROP FUNCTION tenancy.purge_closed_account(integer);
CREATE FUNCTION tenancy.purge_closed_account(p_limit integer)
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
  RETURN p_limit - v_left;
END
$$;
REVOKE ALL ON FUNCTION tenancy.purge_closed_account(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tenancy.purge_closed_account(integer) TO mados_app;
