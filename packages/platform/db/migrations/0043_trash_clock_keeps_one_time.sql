-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE OR REPLACE FUNCTION tenancy.trash_clock() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_column text := TG_ARGV[0];
  v_old timestamptz;
  v_new timestamptz := (to_jsonb(NEW) ->> v_column)::timestamptz;
BEGIN
  IF pg_has_role(current_user, 'mados_migrator', 'MEMBER') THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    v_old := (to_jsonb(OLD) ->> v_column)::timestamptz;
  END IF;
  IF v_new IS NULL THEN
    RETURN NEW;
  ELSIF v_old IS NULL THEN
    IF v_new BETWEEN now() - interval '5 minutes' AND clock_timestamp() + interval '5 minutes' THEN
      RETURN NEW;
    END IF;
    RETURN jsonb_populate_record(NEW, jsonb_build_object(v_column, now()));
  ELSIF abs(extract(epoch FROM v_new - v_old)) < 0.001 THEN
    RETURN jsonb_populate_record(NEW, jsonb_build_object(v_column, v_old));
  END IF;
  RAISE EXCEPTION '%.% is the database''s own clock: it is set when the row goes, and never moves', TG_TABLE_NAME, v_column
    USING ERRCODE = 'insufficient_privilege';
END
$$;
REVOKE ALL ON FUNCTION tenancy.trash_clock() FROM PUBLIC;
