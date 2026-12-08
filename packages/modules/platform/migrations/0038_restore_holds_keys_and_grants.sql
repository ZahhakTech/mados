-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION recovery.platform_hold(p_window_end timestamptz) RETURNS jsonb
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_keys bigint;
  v_grants bigint;
  v_now text := to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
BEGIN
  UPDATE public.platform_objects SET data = data || jsonb_build_object('heldSince', v_now)
   WHERE kind = 'key' AND deleted_at IS NULL AND data->>'status' = 'active' AND created_at < p_window_end AND NOT data ? 'heldSince';
  GET DIAGNOSTICS v_keys = ROW_COUNT;
  UPDATE public.platform_objects SET data = data || jsonb_build_object('heldSince', v_now)
   WHERE kind = 'grant' AND deleted_at IS NULL AND data->>'status' = 'active' AND created_at < p_window_end AND NOT data ? 'heldSince';
  GET DIAGNOSTICS v_grants = ROW_COUNT;
  RETURN jsonb_build_object('keys', v_keys, 'grants', v_grants);
END
$$;
REVOKE ALL ON FUNCTION recovery.platform_hold(timestamptz) FROM PUBLIC;

INSERT INTO recovery.hold_types (holder, why) VALUES
  ('recovery.platform_hold(timestamptz)', 'A key or an agent''s Grant a lost revocation would let act again waits until someone who may manage it confirms it.');
