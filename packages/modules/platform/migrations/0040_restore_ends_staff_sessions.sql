-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE recovery.session_ends (
  account_id uuid NOT NULL,
  user_id uuid NOT NULL,
  asked_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error text CHECK (last_error IS NULL OR length(last_error) <= 2000),
  PRIMARY KEY (account_id, user_id)
);
CREATE INDEX session_ends_waiting ON recovery.session_ends (asked_at) WHERE ended_at IS NULL;
ALTER TABLE recovery.session_ends ENABLE ROW LEVEL SECURITY;
ALTER TABLE recovery.session_ends FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON recovery.session_ends TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_own_account ON recovery.session_ends TO mados_app USING (account_id = tenancy.account_id()) WITH CHECK (account_id = tenancy.account_id());
REVOKE ALL ON recovery.session_ends FROM PUBLIC;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('recovery.session_ends', 'stays', 'Which staff sessions a restore ended is the cell''s and Account''s own record of that restore.');

CREATE OR REPLACE FUNCTION recovery.platform_hold(p_window_end timestamptz) RETURNS jsonb
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_keys bigint;
  v_grants bigint;
  v_sessions bigint;
  v_now text := to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
BEGIN
  UPDATE public.platform_objects SET data = data || jsonb_build_object('heldSince', v_now)
   WHERE kind = 'key' AND deleted_at IS NULL AND data->>'status' = 'active' AND created_at < p_window_end AND NOT data ? 'heldSince';
  GET DIAGNOSTICS v_keys = ROW_COUNT;
  UPDATE public.platform_objects SET data = data || jsonb_build_object('heldSince', v_now)
   WHERE kind = 'grant' AND deleted_at IS NULL AND data->>'status' = 'active' AND created_at < p_window_end AND NOT data ? 'heldSince';
  GET DIAGNOSTICS v_grants = ROW_COUNT;
  UPDATE public.users SET sessions_ended_at = greatest(coalesce(sessions_ended_at, '-infinity'::timestamptz), now())
   WHERE deactivated_at IS NULL;
  INSERT INTO recovery.session_ends AS e (account_id, user_id)
  SELECT u.account_id, u.id FROM public.users u WHERE u.deactivated_at IS NULL
  ON CONFLICT (account_id, user_id) DO UPDATE SET asked_at = now(), ended_at = NULL, attempts = 0, last_error = NULL;
  GET DIAGNOSTICS v_sessions = ROW_COUNT;
  RETURN jsonb_build_object('keys', v_keys, 'grants', v_grants, 'sessions', v_sessions);
END
$$;
REVOKE ALL ON FUNCTION recovery.platform_hold(timestamptz) FROM PUBLIC;

CREATE FUNCTION recovery.session_ends_waiting(p_limit integer)
  RETURNS TABLE (account_id uuid, user_id uuid, email text, host text)
  LANGUAGE sql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT e.account_id, e.user_id, u.email,
           (SELECT h.host FROM identity.hosts h WHERE h.account_id = e.account_id AND h.kind = 'app' AND h.removed_at IS NULL ORDER BY h.created_at LIMIT 1)
      FROM recovery.session_ends e JOIN public.users u ON u.account_id = e.account_id AND u.id = e.user_id
     WHERE e.ended_at IS NULL AND e.attempts < 50
     ORDER BY e.attempts, e.asked_at LIMIT p_limit
  $$;
REVOKE ALL ON FUNCTION recovery.session_ends_waiting(integer) FROM PUBLIC;

CREATE FUNCTION recovery.session_ended(p_account uuid, p_user uuid) RETURNS void
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  UPDATE public.users SET sessions_ended_at = greatest(coalesce(sessions_ended_at, '-infinity'::timestamptz), now())
   WHERE account_id = p_account AND id = p_user;
  UPDATE recovery.session_ends SET ended_at = now(), last_error = NULL WHERE account_id = p_account AND user_id = p_user AND ended_at IS NULL;
END
$$;
REVOKE ALL ON FUNCTION recovery.session_ended(uuid, uuid) FROM PUBLIC;

CREATE FUNCTION recovery.session_end_failed(p_account uuid, p_user uuid, p_error text) RETURNS void
  LANGUAGE sql
  SET search_path = pg_catalog, pg_temp
  AS $$
    UPDATE recovery.session_ends SET attempts = attempts + 1, last_error = left(coalesce(p_error, 'failed'), 2000)
     WHERE account_id = p_account AND user_id = p_user AND ended_at IS NULL
  $$;
REVOKE ALL ON FUNCTION recovery.session_end_failed(uuid, uuid, text) FROM PUBLIC;
