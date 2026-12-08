-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

REVOKE INSERT, UPDATE ON payments.accounts FROM mados_app;
GRANT INSERT (account_id, id, sub_account_id, provider, provider_account_id, label, is_default, created_at, deleted_at, version)
  ON payments.accounts TO mados_app;
GRANT UPDATE (account_id, id, sub_account_id, label, is_default, created_at, deleted_at, version)
  ON payments.accounts TO mados_app;

DROP FUNCTION payments.account_status_set(uuid, boolean);

CREATE FUNCTION payments.account_status_set(p_id uuid, p_ready boolean, p_requirements text[] DEFAULT NULL, p_losses text DEFAULT NULL) RETURNS boolean
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
BEGIN
  IF t.account_id IS NULL OR t.principal_kind IS DISTINCT FROM 'provider' OR t.principal_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RAISE EXCEPTION 'a Payment account''s status comes only from the payment provider''s signed event' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM tenancy.provider_connections c
     JOIN payments.accounts a ON a.account_id = c.account_id AND a.id = p_id
     WHERE c.account_id = t.account_id AND c.id = t.principal_id::uuid AND c.revoked_at IS NULL
       AND c.provider = a.provider AND c.ref = p_id::text
  ) THEN
    RAISE EXCEPTION 'this event was not signed for that Payment account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_losses IS NOT NULL AND p_losses NOT IN ('provider', 'platform') THEN
    RAISE EXCEPTION 'who carries the losses is the provider or the platform' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  UPDATE payments.accounts
     SET status = CASE WHEN p_ready THEN 'ready' ELSE 'onboarding' END,
         requirements = coalesce(p_requirements, requirements),
         losses_carried_by = coalesce(p_losses, losses_carried_by),
         version = version + 1
   WHERE account_id = t.account_id AND id = p_id AND status <> 'disconnected' AND deleted_at IS NULL;
  RETURN FOUND;
END
$$;
REVOKE ALL ON FUNCTION payments.account_status_set(uuid, boolean, text[], text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION payments.account_status_set(uuid, boolean, text[], text) TO mados_app;
