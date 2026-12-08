-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE OR REPLACE FUNCTION recovery.restore_begin(p_lost_at timestamptz, p_by text) RETURNS uuid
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
  PERFORM engine.charge_hold_put('restore', format('A restore to %s: nothing is charged, refunded or paid out until its journal, inbound events and money are merged (restore step 2).', p_lost_at), p_by);
  RETURN v_id;
END
$$;
REVOKE ALL ON FUNCTION recovery.restore_begin(timestamptz, text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION recovery.restore_reopen(p_restore uuid, p_evidence text, p_by text) RETURNS boolean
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
    RAISE EXCEPTION 'sending and charging reopen only after the journal was replayed' USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  UPDATE recovery.restores SET reopened_at = coalesce(reopened_at, now()) WHERE id = p_restore;
  PERFORM engine.charge_hold_clear('restore', p_evidence, p_by);
  RETURN engine.send_hold_clear('restore', p_evidence, p_by);
END
$$;
REVOKE ALL ON FUNCTION recovery.restore_reopen(uuid, text, text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION recovery.restore_clear(p_restore uuid, p_condition text, p_evidence text, p_by text) RETURNS boolean
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF p_condition NOT IN ('charging', 'marketing', 'sessions') THEN
    RAISE EXCEPTION 'on-call clears charging, marketing or sessions; keys and Grants are confirmed by their owners' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF coalesce(btrim(p_evidence), '') = '' OR coalesce(btrim(p_by), '') = '' THEN
    RAISE EXCEPTION 'a condition is cleared by someone, on evidence' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_condition = 'charging' THEN
    IF NOT EXISTS (SELECT 1 FROM recovery.restores WHERE id = p_restore) THEN
      RAISE EXCEPTION 'no restore %', p_restore USING ERRCODE = 'no_data_found';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM recovery.restores WHERE id = p_restore AND replayed_at IS NOT NULL) THEN
      RAISE EXCEPTION 'charging reopens only after the journal was replayed' USING ERRCODE = 'object_not_in_prerequisite_state';
    END IF;
    UPDATE recovery.restores SET cleared = cleared || jsonb_build_object('charging', jsonb_build_object('at', now(), 'by', p_by, 'evidence', p_evidence))
     WHERE id = p_restore AND NOT cleared ? 'charging';
    RETURN engine.charge_hold_clear('restore', p_evidence, p_by);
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
