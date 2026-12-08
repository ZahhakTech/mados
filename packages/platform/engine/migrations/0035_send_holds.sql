-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE engine.send_holds (
  hold text PRIMARY KEY CHECK (hold ~ '^[a-z][a-z0-9-]*(:[a-z0-9-]+)*$' AND length(hold) <= 100),
  purposes text[] NOT NULL CHECK (cardinality(purposes) > 0 AND array_position(purposes, NULL) IS NULL),
  since timestamptz NOT NULL DEFAULT now(),
  why text NOT NULL CHECK (btrim(why) <> '' AND length(why) <= 2000)
);
ALTER TABLE engine.send_holds ENABLE ROW LEVEL SECURITY;
ALTER TABLE engine.send_holds FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON engine.send_holds TO mados_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON engine.send_holds FROM PUBLIC;

CREATE TABLE engine.send_hold_log (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  hold text NOT NULL,
  action text NOT NULL CHECK (action IN ('put', 'cleared')),
  purposes text[],
  note text NOT NULL CHECK (btrim(note) <> '' AND length(note) <= 2000),
  by text NOT NULL CHECK (btrim(by) <> '' AND length(by) <= 200)
);
ALTER TABLE engine.send_hold_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE engine.send_hold_log FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON engine.send_hold_log TO mados_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON engine.send_hold_log FROM PUBLIC;

CREATE FUNCTION engine.send_hold_put(p_hold text, p_purposes text[], p_why text, p_by text) RETURNS boolean
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_new boolean;
BEGIN
  INSERT INTO engine.send_holds AS h (hold, purposes, why) VALUES (p_hold, p_purposes, p_why)
  ON CONFLICT (hold) DO UPDATE SET purposes = ARRAY(SELECT DISTINCT unnest(h.purposes || EXCLUDED.purposes) ORDER BY 1)
    WHERE NOT (h.purposes @> EXCLUDED.purposes)
  RETURNING (xmax = 0) INTO v_new;
  IF v_new IS TRUE THEN
    INSERT INTO engine.send_hold_log (hold, action, purposes, note, by) VALUES (p_hold, 'put', p_purposes, p_why, p_by);
  END IF;
  RETURN coalesce(v_new, false);
END
$$;
REVOKE ALL ON FUNCTION engine.send_hold_put(text, text[], text, text) FROM PUBLIC;

CREATE FUNCTION engine.send_hold_clear(p_hold text, p_evidence text, p_by text) RETURNS boolean
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_purposes text[];
BEGIN
  IF coalesce(btrim(p_evidence), '') = '' THEN
    RAISE EXCEPTION 'a hold is cleared on evidence, which names what proves it may go' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  DELETE FROM engine.send_holds WHERE hold = p_hold RETURNING purposes INTO v_purposes;
  IF v_purposes IS NULL THEN
    RETURN false;
  END IF;
  INSERT INTO engine.send_hold_log (hold, action, purposes, note, by) VALUES (p_hold, 'cleared', v_purposes, p_evidence, p_by);
  RETURN true;
END
$$;
REVOKE ALL ON FUNCTION engine.send_hold_clear(text, text, text) FROM PUBLIC;

CREATE FUNCTION engine.held_purposes() RETURNS text[]
  LANGUAGE sql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$ SELECT coalesce(array_agg(DISTINCT p ORDER BY p), '{}'::text[]) FROM engine.send_holds h, unnest(h.purposes) p $$;
REVOKE ALL ON FUNCTION engine.held_purposes() FROM PUBLIC;
