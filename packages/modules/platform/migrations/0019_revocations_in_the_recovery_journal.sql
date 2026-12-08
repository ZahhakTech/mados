-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION recovery.platform_apply(p_entry jsonb) RETURNS void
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
    ELSE
      NULL;
  END CASE;
END
$$;
REVOKE ALL ON FUNCTION recovery.platform_apply(jsonb) FROM PUBLIC;

INSERT INTO recovery.journal_types (event_type, kind, applier, why) VALUES
  ('keys.revoked', 'revocation', 'recovery.platform_apply(jsonb)', 'A revoked key stays revoked: no restore lets its secret sign in again.'),
  ('grants.revoked', 'revocation', 'recovery.platform_apply(jsonb)', 'A revoked Grant stays revoked: no restore lets its assistant act again.');
UPDATE recovery.journal_types SET applier = 'recovery.platform_apply(jsonb)'::regprocedure WHERE event_type = 'apps.uninstalled';
