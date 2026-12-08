-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION tenancy.purge_clears_reference(p_key oid) RETURNS boolean
  LANGUAGE sql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT EXISTS (
      SELECT 1 FROM pg_constraint k
      JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE k.oid = p_key AND k.contype = 'f' AND k.confdeltype = 'n'
        AND cardinality(k.conkey) = 3 AND k.confdelsetcols = ARRAY[k.conkey[3]]
        AND (SELECT count(*) = 3
             FROM unnest(k.conkey, k.confkey) WITH ORDINALITY u(child, parent, position)
             JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = u.child
             JOIN pg_attribute b ON b.attrelid = k.confrelid AND b.attnum = u.parent
             WHERE CASE u.position
               WHEN 1 THEN a.attname = 'sub_account_id' AND b.attname = a.attname AND a.attnotnull
               WHEN 2 THEN a.attname = 'account_id' AND b.attname = a.attname AND a.attnotnull
               WHEN 3 THEN b.attname = 'id' AND a.atttypid = 'uuid'::regtype AND NOT a.attnotnull
             END)
        AND tenancy.move_rule_of(n.nspname, c.relname) IS DISTINCT FROM 'stays'
        AND NOT EXISTS (SELECT 1 FROM tenancy.purge_keeps kept
                         WHERE kept.relation IN (n.nspname || '.' || c.relname, n.nspname || '.*'))
    )
  $$;
REVOKE ALL ON FUNCTION tenancy.purge_clears_reference(oid) FROM PUBLIC;

CREATE OR REPLACE FUNCTION tenancy.purge_plan()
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
      WHERE k.contype = 'f' AND (k.confdeltype <> 'n' OR NOT tenancy.purge_clears_reference(k.oid)) AND k.conparentid = 0 AND k.conrelid <> k.confrelid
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
    self := EXISTS (SELECT 1 FROM pg_constraint k WHERE k.contype = 'f' AND (k.confdeltype <> 'n' OR NOT tenancy.purge_clears_reference(k.oid)) AND k.conparentid = 0 AND k.conrelid = t.oid AND k.confrelid = t.oid);
    deletable := concat_ws(' AND ',
      (SELECT 'NOT (' || k.rows || ')' FROM tenancy.purge_keeps k JOIN pg_class c ON c.oid = t.oid JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE k.rows IS NOT NULL AND k.relation = n.nspname || '.' || c.relname),
      (SELECT string_agg(format('NOT EXISTS (SELECT 1 FROM %s r WHERE %s)', k.conrelid::regclass,
                (SELECT string_agg(format('r.%I = x.%I', ca.attname, pa.attname), ' AND ' ORDER BY u.n)
                   FROM unnest(k.conkey, k.confkey) WITH ORDINALITY u(ck, pk, n)
                   JOIN pg_attribute ca ON ca.attrelid = k.conrelid AND ca.attnum = u.ck
                   JOIN pg_attribute pa ON pa.attrelid = k.confrelid AND pa.attnum = u.pk)), ' AND ' ORDER BY k.conname)
         FROM pg_constraint k WHERE k.contype = 'f' AND (k.confdeltype <> 'n' OR NOT tenancy.purge_clears_reference(k.oid)) AND k.conparentid = 0 AND k.confrelid = t.oid));
    RETURN NEXT;
  END LOOP;
END
$$;

CREATE OR REPLACE FUNCTION tenancy.purge_referrers(p_table regclass, p_sub_account_id uuid, p_account_id uuid, p_ids uuid[], p_depth integer)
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
           EXISTS (SELECT 1 FROM pg_constraint g WHERE g.contype = 'f' AND g.confrelid = c.conrelid AND g.confdeltype <> 'c' AND (g.confdeltype <> 'n' OR NOT tenancy.purge_clears_reference(g.oid))) AS referred
    FROM pg_constraint c JOIN pg_class r ON r.oid = c.conrelid JOIN pg_namespace n ON n.oid = r.relnamespace
    WHERE c.contype = 'f' AND c.confrelid = p_table
      AND c.confdeltype <> 'c' AND (c.confdeltype <> 'n' OR NOT tenancy.purge_clears_reference(c.oid))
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
