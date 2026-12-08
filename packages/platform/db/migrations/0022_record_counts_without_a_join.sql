-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE OR REPLACE FUNCTION tenancy.records_count_changed() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_changed integer;
BEGIN
  INSERT INTO public.record_counts (sub_account_id, account_id, kind, live)
    SELECT d.sub_account_id, (SELECT n.account_id FROM new_rows n WHERE n.sub_account_id = d.sub_account_id LIMIT 1), d.kind, sum(d.d)
    FROM (
      SELECT sub_account_id, kind, -1 AS d FROM old_rows WHERE deleted_at IS NULL
      UNION ALL
      SELECT sub_account_id, kind, 1 FROM new_rows WHERE deleted_at IS NULL) d
    GROUP BY d.sub_account_id, d.kind HAVING sum(d.d) <> 0;
  GET DIAGNOSTICS v_changed = ROW_COUNT;
  IF v_changed > 0 THEN
    PERFORM tenancy.fold_record_counts(k.sub_account_id, k.account_id, k.kind)
      FROM (SELECT DISTINCT sub_account_id, account_id, kind FROM new_rows) k;
  END IF;
  RETURN NULL;
END
$$;
