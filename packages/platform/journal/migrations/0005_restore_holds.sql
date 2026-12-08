-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE recovery.restores (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lost_at timestamptz NOT NULL,
  begun_at timestamptz NOT NULL DEFAULT now(),
  replayed_at timestamptz,
  proven boolean,
  unproven_why text,
  window_end timestamptz,
  held jsonb NOT NULL DEFAULT '{}'::jsonb,
  reopened_at timestamptz,
  cleared jsonb NOT NULL DEFAULT '{}'::jsonb
);
ALTER TABLE recovery.restores ENABLE ROW LEVEL SECURITY;
ALTER TABLE recovery.restores FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON recovery.restores TO mados_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON recovery.restores FROM PUBLIC;

CREATE TABLE recovery.hold_types (
  holder regprocedure PRIMARY KEY,
  why text NOT NULL CHECK (btrim(why) <> '')
);
ALTER TABLE recovery.hold_types ENABLE ROW LEVEL SECURITY;
ALTER TABLE recovery.hold_types FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON recovery.hold_types TO mados_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON recovery.hold_types FROM PUBLIC;

CREATE FUNCTION recovery.restore_begin(p_lost_at timestamptz, p_by text) RETURNS uuid
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_id uuid;
BEGIN
  IF p_lost_at IS NULL OR p_lost_at > now() THEN
    RAISE EXCEPTION 'a restore names the instant its database stands at, which is past' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  INSERT INTO recovery.restores (lost_at) VALUES (p_lost_at) RETURNING id INTO v_id;
  PERFORM engine.send_hold_put('restore', ARRAY['*'], format('A restore to %s: nothing is sent until its journal and inbound events are replayed (restore step 2).', p_lost_at), p_by);
  RETURN v_id;
END
$$;
REVOKE ALL ON FUNCTION recovery.restore_begin(timestamptz, text) FROM PUBLIC;

CREATE FUNCTION recovery.current_restore() RETURNS uuid
  LANGUAGE sql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$ SELECT id FROM recovery.restores ORDER BY begun_at DESC LIMIT 1 $$;
REVOKE ALL ON FUNCTION recovery.current_restore() FROM PUBLIC;

CREATE FUNCTION recovery.restore_replayed(p_restore uuid, p_proven boolean, p_why text, p_by text) RETURNS jsonb
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_restore recovery.restores;
  v_holder record;
  v_held jsonb := '{}'::jsonb;
  v_one jsonb;
BEGIN
  SELECT * INTO v_restore FROM recovery.restores WHERE id = p_restore FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no restore %', p_restore USING ERRCODE = 'no_data_found';
  END IF;
  IF v_restore.proven IS FALSE THEN
    UPDATE recovery.restores SET replayed_at = now() WHERE id = p_restore;
    RETURN v_restore.held;
  END IF;
  IF p_proven THEN
    UPDATE recovery.restores SET replayed_at = now(), proven = true WHERE id = p_restore;
    RETURN '{}'::jsonb;
  END IF;
  IF coalesce(btrim(p_why), '') = '' THEN
    RAISE EXCEPTION 'an unproven journal says why' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  FOR v_holder IN SELECT holder FROM recovery.hold_types ORDER BY holder::text LOOP
    EXECUTE format('SELECT %s($1)', v_holder.holder::oid::regproc::text) INTO v_one USING v_restore.lost_at;
    v_held := v_held || jsonb_build_object(v_holder.holder::oid::regproc::text, coalesce(v_one, '{}'::jsonb));
  END LOOP;
  PERFORM engine.send_hold_put('restore-unproven', ARRAY['marketing'],
    format('A restore to %s whose journal is not proven complete (%s): marketing waits until consent is reconciled from the recovery log and the providers.', v_restore.lost_at, p_why), p_by);
  UPDATE recovery.restores SET replayed_at = now(), proven = false, unproven_why = p_why, window_end = v_restore.lost_at, held = v_held WHERE id = p_restore;
  RETURN v_held;
END
$$;
REVOKE ALL ON FUNCTION recovery.restore_replayed(uuid, boolean, text, text) FROM PUBLIC;

CREATE FUNCTION recovery.restore_reopen(p_restore uuid, p_evidence text, p_by text) RETURNS boolean
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_restore recovery.restores;
BEGIN
  SELECT * INTO v_restore FROM recovery.restores WHERE id = p_restore FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no restore %', p_restore USING ERRCODE = 'no_data_found';
  END IF;
  IF v_restore.replayed_at IS NULL THEN
    RAISE EXCEPTION 'sending reopens only after the journal was replayed' USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  UPDATE recovery.restores SET reopened_at = coalesce(reopened_at, now()) WHERE id = p_restore;
  RETURN engine.send_hold_clear('restore', p_evidence, p_by);
END
$$;
REVOKE ALL ON FUNCTION recovery.restore_reopen(uuid, text, text) FROM PUBLIC;

CREATE FUNCTION recovery.restore_clear(p_restore uuid, p_condition text, p_evidence text, p_by text) RETURNS boolean
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF p_condition NOT IN ('marketing', 'sessions') THEN
    RAISE EXCEPTION 'on-call clears marketing or sessions; keys and Grants are confirmed by their owners' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF coalesce(btrim(p_evidence), '') = '' OR coalesce(btrim(p_by), '') = '' THEN
    RAISE EXCEPTION 'a condition is cleared by someone, on evidence' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  UPDATE recovery.restores SET cleared = cleared || jsonb_build_object(p_condition, jsonb_build_object('at', now(), 'by', p_by, 'evidence', p_evidence))
   WHERE id = p_restore AND proven IS FALSE AND NOT cleared ? p_condition;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  IF p_condition = 'marketing' THEN
    PERFORM engine.send_hold_clear('restore-unproven', p_evidence, p_by);
  END IF;
  RETURN true;
END
$$;
REVOKE ALL ON FUNCTION recovery.restore_clear(uuid, text, text, text) FROM PUBLIC;

CREATE FUNCTION recovery.sessions_from() RETURNS timestamptz
  LANGUAGE sql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$ SELECT max(r.window_end) FROM recovery.restores r WHERE r.proven IS FALSE AND NOT r.cleared ? 'sessions' $$;
REVOKE ALL ON FUNCTION recovery.sessions_from() FROM PUBLIC;
