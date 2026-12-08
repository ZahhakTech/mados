-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION recovery.ai_apply(p_entry jsonb) RETURNS void
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_account uuid := (p_entry->>'accountId')::uuid;
  v_ref jsonb := coalesce(p_entry->'ref', '{}'::jsonb);
  v_connection uuid;
  v_hook_secret uuid;
  v_connection_secret uuid;
BEGIN
  IF p_entry->>'eventType' IS DISTINCT FROM 'routines.webhook.rotated' THEN
    RETURN;
  END IF;
  SELECT r.hook_connection_id, r.hook_secret_id INTO v_connection, v_hook_secret FROM public.ai_routines r
   WHERE r.account_id = v_account AND r.id = (v_ref->>'routineId')::uuid
     AND r.hook_secret_id IS NOT NULL AND r.hook_secret_id IS DISTINCT FROM (v_ref->>'hookSecretId')::uuid
   FOR UPDATE;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  UPDATE public.ai_routines r SET hook_id = NULL, hook_connection_id = NULL, hook_secret_id = NULL, version = r.version + 1
   WHERE r.account_id = v_account AND r.id = (v_ref->>'routineId')::uuid;
  IF v_connection IS NOT NULL THEN
    SELECT c.secret_id INTO v_connection_secret FROM tenancy.provider_connections c WHERE c.account_id = v_account AND c.id = v_connection FOR UPDATE;
    UPDATE tenancy.provider_connections c SET revoked_at = coalesce(c.revoked_at, now()), secret_id = NULL
     WHERE c.account_id = v_account AND c.id = v_connection;
  END IF;
  DELETE FROM secrets.secrets s WHERE s.account_id = v_account AND s.id IN (v_hook_secret, v_connection_secret);
END
$$;
REVOKE ALL ON FUNCTION recovery.ai_apply(jsonb) FROM PUBLIC;

INSERT INTO recovery.journal_types (event_type, kind, applier, why) VALUES
  ('routines.webhook.rotated', 'revocation', 'recovery.ai_apply(jsonb)', 'A Routine''s old webhook secret starts nothing after a rotation: no restore makes it verify again.');
