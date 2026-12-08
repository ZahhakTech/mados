-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE OR REPLACE FUNCTION recovery.platform_apply(p_entry jsonb) RETURNS void
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_account uuid := (p_entry->>'accountId')::uuid;
  v_ref jsonb := coalesce(p_entry->'ref', '{}'::jsonb);
BEGIN
  CASE p_entry->>'eventType'
    WHEN 'keys.revoked' THEN
      UPDATE public.platform_objects SET data = jsonb_set(data, '{status}', '"revoked"')
       WHERE account_id = v_account AND kind = 'key' AND id = (v_ref->>'keyId')::uuid AND data->>'status' IS DISTINCT FROM 'revoked';
    WHEN 'grants.revoked' THEN
      UPDATE public.platform_objects SET data = jsonb_set(data, '{status}', '"revoked"')
       WHERE account_id = v_account AND kind = 'grant' AND id = (v_ref->>'grantId')::uuid AND data->>'status' = 'active';
    WHEN 'apps.uninstalled' THEN
      UPDATE public.platform_objects SET data = jsonb_set(data, '{status}', '"uninstalled"')
       WHERE account_id = v_account AND kind = 'app' AND id = (v_ref->>'appId')::uuid AND data->>'status' IS DISTINCT FROM 'uninstalled';
    WHEN 'users.removed' THEN
      UPDATE public.users SET deactivated_at = coalesce((v_ref->>'removedAt')::timestamptz, (p_entry->>'at')::timestamptz, now())
       WHERE account_id = v_account AND id = (v_ref->>'userId')::uuid AND deactivated_at IS NULL;
      UPDATE public.platform_objects SET data = jsonb_set(data, '{status}', '"ended"')
       WHERE account_id = v_account AND kind = 'grant' AND data->>'sponsorId' = v_ref->>'userId' AND data->>'status' = 'active';
    WHEN 'operator-access.revoked' THEN
      UPDATE tenancy.operator_access SET revoked_at = coalesce(revoked_at, (p_entry->>'at')::timestamptz, now())
       WHERE account_id = v_account AND id = (v_ref->>'accessId')::uuid;
      UPDATE public.platform_objects SET data = jsonb_set(data, '{status}', '"revoked"')
       WHERE account_id = v_account AND kind = 'operator-access' AND id = (v_ref->>'accessId')::uuid AND data->>'status' IS DISTINCT FROM 'revoked';
    WHEN 'keys.rotated' THEN
      UPDATE public.platform_objects
         SET data = data || jsonb_build_object('secretHash', v_ref->>'secretHash', 'previousSecretHash', v_ref->>'previousSecretHash',
                                               'previousValidUntil', v_ref->>'previousValidUntil', 'lastFour', v_ref->>'lastFour')
       WHERE account_id = v_account AND kind = 'key' AND id = (v_ref->>'keyId')::uuid AND coalesce(v_ref->>'secretHash', '') <> ''
         AND data->>'secretHash' IS DISTINCT FROM v_ref->>'secretHash' AND data->>'status' IS DISTINCT FROM 'revoked';
    WHEN 'developer-apps.secret.rotated' THEN
      UPDATE public.platform_objects SET data = jsonb_set(data, '{clientSecretHash}', to_jsonb(v_ref->>'clientSecretHash'))
       WHERE account_id = v_account AND kind = 'developer-app' AND id = (v_ref->>'developerAppId')::uuid AND coalesce(v_ref->>'clientSecretHash', '') <> ''
         AND data->>'clientSecretHash' IS DISTINCT FROM v_ref->>'clientSecretHash';
    ELSE
      NULL;
  END CASE;
END
$$;
REVOKE ALL ON FUNCTION recovery.platform_apply(jsonb) FROM PUBLIC;

INSERT INTO recovery.journal_types (event_type, kind, applier, why) VALUES
  ('developer-apps.secret.rotated', 'revocation', 'recovery.platform_apply(jsonb)', 'A developer app''s rotated secret stays dead: no restore makes it the app''s secret again.');
