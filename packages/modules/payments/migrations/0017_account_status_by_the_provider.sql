-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE payments.accounts ALTER COLUMN status SET DEFAULT 'onboarding';
REVOKE INSERT, UPDATE ON payments.accounts FROM mados_app;
GRANT INSERT (account_id, id, sub_account_id, provider, provider_account_id, label, requirements, losses_carried_by, is_default, created_at, deleted_at, version)
  ON payments.accounts TO mados_app;
GRANT UPDATE (account_id, id, sub_account_id, provider, provider_account_id, label, requirements, losses_carried_by, is_default, created_at, deleted_at, version)
  ON payments.accounts TO mados_app;

CREATE FUNCTION payments.account_status_set(p_id uuid, p_ready boolean) RETURNS boolean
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
  UPDATE payments.accounts SET status = CASE WHEN p_ready THEN 'ready' ELSE 'onboarding' END
   WHERE account_id = t.account_id AND id = p_id AND status <> 'disconnected' AND deleted_at IS NULL;
  RETURN FOUND;
END
$$;
REVOKE ALL ON FUNCTION payments.account_status_set(uuid, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION payments.account_status_set(uuid, boolean) TO mados_app;

CREATE FUNCTION payments.account_disconnect(p_id uuid) RETURNS boolean
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF NOT permissions.caller_may('payments', 'manage-settings') THEN
    RAISE EXCEPTION 'only a caller whose Role may manage Payments settings disconnects a Payment account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE payments.accounts a SET status = 'disconnected', is_default = false, version = a.version + 1
   WHERE a.account_id = tenancy.account_id() AND a.id = p_id AND a.status <> 'disconnected'
     AND (a.sub_account_id = ANY (tenancy.sub_account_ids()) OR (a.sub_account_id IS NULL AND tenancy.sub_account_id() IS NULL));
  RETURN FOUND;
END
$$;
REVOKE ALL ON FUNCTION payments.account_disconnect(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION payments.account_disconnect(uuid) TO mados_app;
