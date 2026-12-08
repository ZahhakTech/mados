-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION recovery.workflows_apply(p_entry jsonb) RETURNS void
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_account uuid := (p_entry ->> 'accountId')::uuid;
  v_ref jsonb := coalesce(p_entry -> 'ref', '{}'::jsonb);
  v_at timestamptz := coalesce((p_entry ->> 'at')::timestamptz, now());
BEGIN
  IF p_entry ->> 'eventType' = 'workflows.inbound-webhook.rotated' AND v_ref ->> 'revokedConnectionId' IS NOT NULL THEN
    UPDATE tenancy.provider_connections
       SET revoked_at = v_at
     WHERE account_id = v_account AND id = (v_ref ->> 'revokedConnectionId')::uuid AND revoked_at IS NULL;
  END IF;
END
$$;
REVOKE ALL ON FUNCTION recovery.workflows_apply(jsonb) FROM PUBLIC;

INSERT INTO recovery.journal_types (event_type, kind, applier, why) VALUES
  ('workflows.inbound-webhook.rotated', 'revocation', 'recovery.workflows_apply(jsonb)',
   'A rotated inbound webhook''s old address stops at once: no restore lets it start the workflow again.');
