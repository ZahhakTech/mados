-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION tenancy.hoist_policy_calls() RETURNS integer
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  p record;
  v_qual text;
  v_check text;
  v_count integer := 0;
  v_call text := '(?<!SELECT )tenancy\.(account_id|sub_account_id|principal_kind|principal_id|on_behalf_of)\(\)';
  v_ids text := '(?<!SELECT )tenancy\.sub_account_ids\(\)';
BEGIN
  FOR p IN
    SELECT schemaname, tablename, policyname, qual, with_check FROM pg_policies
    WHERE NOT ('mados_migrator' = ANY (roles)) AND (qual ~ 'tenancy\.' OR with_check ~ 'tenancy\.')
    ORDER BY 1, 2, 3
  LOOP
    v_qual := regexp_replace(regexp_replace(p.qual, v_ids, '(SELECT tenancy.sub_account_ids())::uuid[]', 'g'), v_call, '(SELECT tenancy.\1())', 'g');
    v_check := regexp_replace(regexp_replace(p.with_check, v_ids, '(SELECT tenancy.sub_account_ids())::uuid[]', 'g'), v_call, '(SELECT tenancy.\1())', 'g');
    IF v_qual IS DISTINCT FROM p.qual THEN
      EXECUTE format('ALTER POLICY %I ON %I.%I USING (%s)', p.policyname, p.schemaname, p.tablename, v_qual);
      v_count := v_count + 1;
    END IF;
    IF v_check IS DISTINCT FROM p.with_check THEN
      EXECUTE format('ALTER POLICY %I ON %I.%I WITH CHECK (%s)', p.policyname, p.schemaname, p.tablename, v_check);
      v_count := v_count + 1;
    END IF;
  END LOOP;
  RETURN v_count;
END
$$;
REVOKE ALL ON FUNCTION tenancy.hoist_policy_calls() FROM PUBLIC;
SELECT tenancy.hoist_policy_calls();

CREATE INDEX records_live_by_kind ON records (sub_account_id, account_id, kind, created_at DESC, id DESC) WHERE deleted_at IS NULL;
CREATE INDEX records_live_ids ON records (sub_account_id, account_id, kind, id) WHERE deleted_at IS NULL;
CREATE INDEX records_trash_by_kind ON records (sub_account_id, account_id, kind, created_at DESC, id DESC) WHERE deleted_at IS NOT NULL;

CREATE TABLE record_counts (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  kind text NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  live bigint NOT NULL,
  PRIMARY KEY (sub_account_id, account_id, kind, id)
);
ALTER TABLE record_counts ENABLE ROW LEVEL SECURITY;
ALTER TABLE record_counts FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON record_counts TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON record_counts TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT, DELETE ON record_counts TO mados_app;
INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.record_counts', 'moves', 'The counts of the Records that move.');

INSERT INTO record_counts (sub_account_id, account_id, kind, live)
  SELECT sub_account_id, account_id, kind, count(*) FROM records WHERE deleted_at IS NULL GROUP BY 1, 2, 3;

CREATE FUNCTION tenancy.fold_record_counts(p_sub_account_id uuid, p_account_id uuid, p_kind text) RETURNS void
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF (SELECT count(*) FROM public.record_counts WHERE sub_account_id = p_sub_account_id AND account_id = p_account_id AND kind = p_kind) > 32
     AND pg_try_advisory_xact_lock(hashtextextended('record_counts:' || p_sub_account_id::text || ':' || p_kind, 0)) THEN
    WITH gone AS (
      DELETE FROM public.record_counts WHERE sub_account_id = p_sub_account_id AND account_id = p_account_id AND kind = p_kind RETURNING live)
    INSERT INTO public.record_counts (sub_account_id, account_id, kind, live)
      SELECT p_sub_account_id, p_account_id, p_kind, sum(live) FROM gone HAVING count(*) > 0;
  END IF;
END
$$;

CREATE FUNCTION tenancy.records_count_added() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  INSERT INTO public.record_counts (sub_account_id, account_id, kind, live)
    SELECT sub_account_id, account_id, kind, count(*) FROM added WHERE deleted_at IS NULL GROUP BY 1, 2, 3;
  PERFORM tenancy.fold_record_counts(k.sub_account_id, k.account_id, k.kind)
    FROM (SELECT DISTINCT sub_account_id, account_id, kind FROM added) k;
  RETURN NULL;
END
$$;

CREATE FUNCTION tenancy.records_count_changed() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  INSERT INTO public.record_counts (sub_account_id, account_id, kind, live)
    SELECT n.sub_account_id, n.account_id, n.kind, sum(CASE WHEN n.deleted_at IS NULL THEN 1 ELSE -1 END)
    FROM old_rows o JOIN new_rows n ON n.id = o.id AND n.sub_account_id = o.sub_account_id
    WHERE (o.deleted_at IS NULL) <> (n.deleted_at IS NULL)
    GROUP BY 1, 2, 3;
  PERFORM tenancy.fold_record_counts(k.sub_account_id, k.account_id, k.kind)
    FROM (SELECT DISTINCT n.sub_account_id, n.account_id, n.kind FROM old_rows o JOIN new_rows n ON n.id = o.id AND n.sub_account_id = o.sub_account_id
          WHERE (o.deleted_at IS NULL) <> (n.deleted_at IS NULL)) k;
  RETURN NULL;
END
$$;

CREATE FUNCTION tenancy.records_count_removed() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  INSERT INTO public.record_counts (sub_account_id, account_id, kind, live)
    SELECT sub_account_id, account_id, kind, -count(*) FROM removed WHERE deleted_at IS NULL GROUP BY 1, 2, 3;
  PERFORM tenancy.fold_record_counts(k.sub_account_id, k.account_id, k.kind)
    FROM (SELECT DISTINCT sub_account_id, account_id, kind FROM removed) k;
  RETURN NULL;
END
$$;

CREATE TRIGGER records_count_added AFTER INSERT ON records REFERENCING NEW TABLE AS added
  FOR EACH STATEMENT EXECUTE FUNCTION tenancy.records_count_added();
CREATE TRIGGER records_count_changed AFTER UPDATE ON records REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION tenancy.records_count_changed();
CREATE TRIGGER records_count_removed AFTER DELETE ON records REFERENCING OLD TABLE AS removed
  FOR EACH STATEMENT EXECUTE FUNCTION tenancy.records_count_removed();
ALTER TABLE records ENABLE ALWAYS TRIGGER records_count_added;
ALTER TABLE records ENABLE ALWAYS TRIGGER records_count_changed;
ALTER TABLE records ENABLE ALWAYS TRIGGER records_count_removed;
