-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE engine.platform_tools ADD COLUMN raises regproc;

ALTER FUNCTION engine.raise_platform_due(integer) RENAME TO raise_platform_purges;

CREATE FUNCTION engine.raise_platform_due(p_limit integer) RETURNS integer
  LANGUAGE plpgsql
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
DECLARE
  v_total integer := engine.raise_platform_purges(p_limit);
  v_n integer;
  r record;
BEGIN
  FOR r IN SELECT t.raises FROM engine.platform_tools t WHERE t.raises IS NOT NULL ORDER BY t.tool LOOP
    EXECUTE format('SELECT %s($1)', r.raises) USING p_limit INTO v_n;
    v_total := v_total + coalesce(v_n, 0);
  END LOOP;
  RETURN v_total;
END
$$;
REVOKE ALL ON FUNCTION engine.raise_platform_due(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION engine.raise_platform_purges(integer) FROM PUBLIC;
