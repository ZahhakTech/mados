-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

DROP POLICY app_add ON platform_objects;
DROP POLICY app_change ON platform_objects;
DROP POLICY app_remove ON platform_objects;
CREATE POLICY app_add ON platform_objects FOR INSERT TO mados_app
  WITH CHECK (account_id = tenancy.account_id() AND (sub_account_id = ANY (tenancy.sub_account_ids()) OR (sub_account_id IS NULL AND tenancy.sub_account_id() IS NULL))
              AND kind NOT IN ('key', 'app', 'invitation', 'grant'));
CREATE POLICY app_change ON platform_objects FOR UPDATE TO mados_app
  USING (account_id = tenancy.account_id() AND (sub_account_id IS NULL OR sub_account_id = ANY (tenancy.sub_account_ids())))
  WITH CHECK (account_id = tenancy.account_id() AND (sub_account_id = ANY (tenancy.sub_account_ids()) OR (sub_account_id IS NULL AND tenancy.sub_account_id() IS NULL))
              AND kind NOT IN ('key', 'app', 'invitation', 'grant'));
CREATE POLICY app_remove ON platform_objects FOR DELETE TO mados_app
  USING (account_id = tenancy.account_id() AND (sub_account_id = ANY (tenancy.sub_account_ids()) OR (sub_account_id IS NULL AND tenancy.sub_account_id() IS NULL))
         AND kind NOT IN ('key', 'app', 'invitation', 'grant'));

CREATE FUNCTION public.platform_grant_put(p_id uuid, p_sub_account_id uuid, p_user_id uuid, p_data jsonb, p_deleted boolean, p_remove boolean)
  RETURNS SETOF public.platform_objects
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v public.platform_objects;
  v_found boolean;
  v_place uuid;
  v_xact xid8 := pg_current_xact_id_if_assigned();
BEGIN
  IF t.account_id IS NULL OR p_id IS NULL THEN
    RAISE EXCEPTION 'a Grant is written inside a tenant transaction, by its id' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF v_xact IS NULL OR NOT EXISTS (
    SELECT 1 FROM tenancy.call_claims c
     WHERE c.backend = pg_backend_pid() AND c.xact = v_xact AND c.place = tenancy.claim_place(t)
       AND c.tool IN ('grants.create', 'grants.update', 'grants.revoke', 'grants.confirm', 'send-limits.set', 'users.remove')
       AND permissions.caller_may_tool(c.tool)
  ) THEN
    RAISE EXCEPTION 'a Grant is written only by the tools that give, narrow, confirm and revoke Grants' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT * INTO v FROM public.platform_objects o WHERE o.account_id = t.account_id AND o.id = p_id FOR UPDATE;
  v_found := FOUND;
  IF v_found AND v.kind <> 'grant' THEN
    RAISE EXCEPTION 'object % is not a Grant', p_id USING ERRCODE = 'insufficient_privilege';
  END IF;
  v_place := CASE WHEN v_found THEN v.sub_account_id ELSE p_sub_account_id END;
  IF (v_place = ANY (t.sub_account_ids) OR (v_place IS NULL AND t.sub_account_id IS NULL)) IS NOT TRUE THEN
    RAISE EXCEPTION 'this transaction does not reach the place of Grant %', p_id USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF coalesce(p_remove, false) THEN
    DELETE FROM public.platform_objects o WHERE o.account_id = t.account_id AND o.id = p_id;
    RETURN;
  END IF;
  IF p_data IS NULL OR jsonb_typeof(p_data) <> 'object' THEN
    RAISE EXCEPTION 'a Grant needs its data' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF v_found THEN
    RETURN QUERY
      UPDATE public.platform_objects o
         SET data = p_data, deleted_at = CASE WHEN coalesce(p_deleted, false) THEN coalesce(o.deleted_at, now()) END,
             version = o.version + 1, updated_at = now()
       WHERE o.account_id = t.account_id AND o.id = p_id
      RETURNING o.*;
  ELSE
    RETURN QUERY
      INSERT INTO public.platform_objects AS o (account_id, id, sub_account_id, kind, user_id, data, deleted_at)
      VALUES (t.account_id, p_id, p_sub_account_id, 'grant', p_user_id, p_data, CASE WHEN coalesce(p_deleted, false) THEN now() END)
      RETURNING o.*;
  END IF;
END
$$;
REVOKE ALL ON FUNCTION public.platform_grant_put(uuid, uuid, uuid, jsonb, boolean, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.platform_grant_put(uuid, uuid, uuid, jsonb, boolean, boolean) TO mados_app;
