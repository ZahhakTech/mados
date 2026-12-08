-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE engine.charge_holds (
  hold text PRIMARY KEY CHECK (hold ~ '^[a-z][a-z0-9-]*(:[a-z0-9-]+)*$' AND length(hold) <= 100),
  since timestamptz NOT NULL DEFAULT now(),
  why text NOT NULL CHECK (btrim(why) <> '' AND length(why) <= 2000)
);
ALTER TABLE engine.charge_holds ENABLE ROW LEVEL SECURITY;
ALTER TABLE engine.charge_holds FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON engine.charge_holds TO mados_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON engine.charge_holds FROM PUBLIC;

CREATE TABLE engine.charge_hold_log (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  hold text NOT NULL,
  action text NOT NULL CHECK (action IN ('put', 'cleared')),
  note text NOT NULL CHECK (btrim(note) <> '' AND length(note) <= 2000),
  by text NOT NULL CHECK (btrim(by) <> '' AND length(by) <= 200)
);
ALTER TABLE engine.charge_hold_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE engine.charge_hold_log FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON engine.charge_hold_log TO mados_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON engine.charge_hold_log FROM PUBLIC;

CREATE FUNCTION engine.charge_hold_put(p_hold text, p_why text, p_by text) RETURNS boolean
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_new boolean := false;
BEGIN
  INSERT INTO engine.charge_holds (hold, why) VALUES (p_hold, p_why)
  ON CONFLICT (hold) DO NOTHING
  RETURNING true INTO v_new;
  IF v_new IS TRUE THEN
    INSERT INTO engine.charge_hold_log (hold, action, note, by) VALUES (p_hold, 'put', p_why, p_by);
  END IF;
  RETURN coalesce(v_new, false);
END
$$;
REVOKE ALL ON FUNCTION engine.charge_hold_put(text, text, text) FROM PUBLIC;

CREATE FUNCTION engine.charge_hold_clear(p_hold text, p_evidence text, p_by text) RETURNS boolean
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_gone text;
BEGIN
  IF coalesce(btrim(p_evidence), '') = '' THEN
    RAISE EXCEPTION 'a hold is cleared on evidence, which names what proves it may go' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  DELETE FROM engine.charge_holds WHERE hold = p_hold RETURNING hold INTO v_gone;
  IF v_gone IS NULL THEN
    RETURN false;
  END IF;
  INSERT INTO engine.charge_hold_log (hold, action, note, by) VALUES (p_hold, 'cleared', p_evidence, p_by);
  RETURN true;
END
$$;
REVOKE ALL ON FUNCTION engine.charge_hold_clear(text, text, text) FROM PUBLIC;

CREATE FUNCTION engine.charging_held() RETURNS boolean
  LANGUAGE sql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$ SELECT EXISTS (SELECT 1 FROM engine.charge_holds) $$;
REVOKE ALL ON FUNCTION engine.charging_held() FROM PUBLIC;

ALTER TABLE engine.platform_tools ADD COLUMN charges boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION engine.raise_platform_due(p_limit integer) RETURNS integer
  LANGUAGE plpgsql
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
DECLARE
  v_total integer := engine.raise_platform_purges(p_limit);
  v_held boolean := engine.charging_held();
  v_n integer;
  r record;
BEGIN
  FOR r IN SELECT t.raises FROM engine.platform_tools t WHERE t.raises IS NOT NULL AND NOT (t.charges AND v_held) ORDER BY t.tool LOOP
    EXECUTE format('SELECT %s($1)', r.raises) USING p_limit INTO v_n;
    v_total := v_total + coalesce(v_n, 0);
  END LOOP;
  RETURN v_total;
END
$$;
REVOKE ALL ON FUNCTION engine.raise_platform_due(integer) FROM PUBLIC;
