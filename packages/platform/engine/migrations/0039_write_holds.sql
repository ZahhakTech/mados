-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE engine.write_holds (
  hold text PRIMARY KEY CHECK (hold ~ '^[a-z][a-z0-9-]*(:[a-z0-9-]+)*$' AND length(hold) <= 100),
  since timestamptz NOT NULL DEFAULT now(),
  why text NOT NULL CHECK (btrim(why) <> '' AND length(why) <= 2000)
);
ALTER TABLE engine.write_holds ENABLE ROW LEVEL SECURITY;
ALTER TABLE engine.write_holds FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON engine.write_holds TO mados_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON engine.write_holds FROM PUBLIC;

CREATE TABLE engine.write_hold_log (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  hold text NOT NULL,
  action text NOT NULL CHECK (action IN ('put', 'cleared')),
  note text NOT NULL CHECK (btrim(note) <> '' AND length(note) <= 2000),
  by text NOT NULL CHECK (btrim(by) <> '' AND length(by) <= 200)
);
ALTER TABLE engine.write_hold_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE engine.write_hold_log FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON engine.write_hold_log TO mados_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON engine.write_hold_log FROM PUBLIC;

CREATE FUNCTION engine.write_hold_put(p_hold text, p_why text, p_by text) RETURNS boolean
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_new boolean := false;
BEGIN
  INSERT INTO engine.write_holds (hold, why) VALUES (p_hold, p_why)
  ON CONFLICT (hold) DO NOTHING
  RETURNING true INTO v_new;
  IF v_new IS TRUE THEN
    INSERT INTO engine.write_hold_log (hold, action, note, by) VALUES (p_hold, 'put', p_why, p_by);
  END IF;
  RETURN coalesce(v_new, false);
END
$$;
REVOKE ALL ON FUNCTION engine.write_hold_put(text, text, text) FROM PUBLIC;

CREATE FUNCTION engine.write_hold_clear(p_hold text, p_evidence text, p_by text) RETURNS boolean
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_gone text;
BEGIN
  IF coalesce(btrim(p_evidence), '') = '' THEN
    RAISE EXCEPTION 'a hold is cleared on evidence, which names what proves it may go' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  DELETE FROM engine.write_holds WHERE hold = p_hold RETURNING hold INTO v_gone;
  IF v_gone IS NULL THEN
    RETURN false;
  END IF;
  INSERT INTO engine.write_hold_log (hold, action, note, by) VALUES (p_hold, 'cleared', p_evidence, p_by);
  RETURN true;
END
$$;
REVOKE ALL ON FUNCTION engine.write_hold_clear(text, text, text) FROM PUBLIC;

CREATE FUNCTION engine.writes_held() RETURNS boolean
  LANGUAGE sql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$ SELECT EXISTS (SELECT 1 FROM engine.write_holds) $$;
REVOKE ALL ON FUNCTION engine.writes_held() FROM PUBLIC;
