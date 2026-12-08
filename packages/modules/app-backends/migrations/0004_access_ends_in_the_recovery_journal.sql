-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION recovery.app_backends_apply(p_entry jsonb) RETURNS void
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_account uuid := (p_entry->>'accountId')::uuid;
  v_ref jsonb := coalesce(p_entry->'ref', '{}'::jsonb);
  v_user uuid := (v_ref->>'userId')::uuid;
  v_at timestamptz := coalesce((v_ref->>'at')::timestamptz, (p_entry->>'at')::timestamptz, now());
BEGIN
  IF v_user IS NULL THEN
    RETURN;
  END IF;
  CASE p_entry->>'eventType'
    WHEN 'sites.backend.user.removed' THEN
      UPDATE public.app_backend_users SET status = 'removed', permission_version = permission_version + 1, updated_at = greatest(updated_at, v_at)
       WHERE account_id = v_account AND id = v_user AND status IN ('pending', 'active');
    WHEN 'sites.backend.user.deleted' THEN
      UPDATE public.app_backend_users SET status = 'deleted', permission_version = permission_version + 1, updated_at = greatest(updated_at, v_at)
       WHERE account_id = v_account AND id = v_user AND status <> 'deleted';
    WHEN 'sites.backend.signed-out' THEN
      NULL;
    ELSE
      RETURN;
  END CASE;
  UPDATE public.app_backend_sessions SET ended_at = v_at
   WHERE account_id = v_account AND user_id = v_user AND ended_at IS NULL AND created_at <= v_at;
END
$$;
REVOKE ALL ON FUNCTION recovery.app_backends_apply(jsonb) FROM PUBLIC;

INSERT INTO recovery.journal_types (event_type, kind, applier, why) VALUES
  ('sites.backend.user.removed', 'revocation', 'recovery.app_backends_apply(jsonb)', 'A removed app user stays removed: no restore lets them sign in to the app again until they sign up again.'),
  ('sites.backend.user.deleted', 'revocation', 'recovery.app_backends_apply(jsonb)', 'An app user who deleted their own account stays deleted: no restore lets them sign in to the app again.'),
  ('sites.backend.signed-out', 'revocation', 'recovery.app_backends_apply(jsonb)', 'Sessions an app user signed out of stay ended: no restore makes them work again.');
