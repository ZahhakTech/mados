-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE tenancy.app_access ADD COLUMN sub_account_id uuid;
ALTER TABLE tenancy.app_access ADD CONSTRAINT app_access_sub_account
  FOREIGN KEY (sub_account_id, account_id) REFERENCES public.sub_accounts (id, account_id);
ALTER TABLE tenancy.app_access ADD CONSTRAINT app_access_only_its_sub_account
  CHECK (sub_account_id IS NULL OR (NOT whole_account AND sub_account_ids <@ ARRAY[sub_account_id]));
CREATE INDEX app_access_by_sub_account ON tenancy.app_access (sub_account_id, account_id) WHERE sub_account_id IS NOT NULL;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('tenancy.app_access', 'moves', 'The reach of the keys and Apps that belong to the Sub-account goes with them; the Account''s own stay.');

CREATE OR REPLACE FUNCTION tenancy.app_access_put(p_app_id uuid, p_whole_account boolean, p_sub_account_ids uuid[], p_revoked boolean)
  RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_tenant tenancy.tenant := tenancy.current();
  v_user text;
  v_whole boolean := coalesce(p_whole_account, false);
  v_place uuid := CASE WHEN coalesce(p_whole_account, false) THEN NULL ELSE v_tenant.sub_account_id END;
BEGIN
  IF v_tenant.account_id IS NULL THEN
    RAISE EXCEPTION 'an App''s reach is recorded only inside a tenant transaction' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_app_id IS NULL THEN
    RAISE EXCEPTION 'an App''s reach needs its id' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_revoked THEN
    INSERT INTO tenancy.app_access AS a (account_id, app_id, whole_account, sub_account_ids, revoked_at, sub_account_id)
      VALUES (v_tenant.account_id, p_app_id, false, '{}', now(), v_tenant.sub_account_id)
      ON CONFLICT (account_id, app_id) DO UPDATE SET revoked_at = coalesce(a.revoked_at, now());
    RETURN;
  END IF;
  v_user := CASE
    WHEN v_tenant.principal_kind = 'user' AND v_tenant.on_behalf_of IS NULL THEN v_tenant.principal_id
    WHEN v_tenant.principal_kind IN ('connected-assistant', 'in-app-assistant', 'routine') THEN v_tenant.on_behalf_of
  END;
  IF v_user IS NULL OR v_user !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RAISE EXCEPTION 'only a User, or an agent acting for one, gives a key or App its reach' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF v_whole THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.users u
      WHERE u.account_id = v_tenant.account_id AND u.id = v_user::uuid AND u.reach = 'all' AND u.deactivated_at IS NULL
    ) THEN
      RAISE EXCEPTION 'only a User who reaches every Sub-account gives a key or App the whole Account' USING ERRCODE = 'insufficient_privilege';
    END IF;
  ELSIF p_sub_account_ids IS NULL OR array_position(p_sub_account_ids, NULL) IS NOT NULL
        OR NOT (p_sub_account_ids <@ v_tenant.sub_account_ids) THEN
    RAISE EXCEPTION 'the key or App names a Sub-account outside this transaction''s scope' USING ERRCODE = 'insufficient_privilege';
  END IF;
  INSERT INTO tenancy.app_access AS a (account_id, app_id, whole_account, sub_account_ids, sub_account_id)
    VALUES (v_tenant.account_id, p_app_id, v_whole, CASE WHEN v_whole THEN '{}'::uuid[] ELSE p_sub_account_ids END, v_place)
    ON CONFLICT (account_id, app_id) DO UPDATE
      SET whole_account = excluded.whole_account, sub_account_ids = excluded.sub_account_ids, sub_account_id = excluded.sub_account_id;
END
$$;
REVOKE ALL ON FUNCTION tenancy.app_access_put(uuid, boolean, uuid[], boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tenancy.app_access_put(uuid, boolean, uuid[], boolean) TO mados_app;
