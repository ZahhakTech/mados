-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

REVOKE UPDATE ON client_settings FROM mados_app;
GRANT UPDATE (time_zone, country, currency, address, logo_file_id, tags, locked, features, paused_at, version) ON client_settings TO mados_app;

CREATE TRIGGER client_settings_trash_clock_new BEFORE INSERT ON client_settings
  FOR EACH ROW WHEN (NEW.deleted_at IS NOT NULL) EXECUTE FUNCTION tenancy.trash_clock('deleted_at');

CREATE FUNCTION account_trash_sub_account(p_sub_account_id uuid, p_trash boolean) RETURNS timestamptz
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_at timestamptz;
BEGIN
  SELECT s.deleted_at INTO v_at FROM public.sub_accounts s
   WHERE s.account_id = t.account_id AND s.id = p_sub_account_id AND s.purged_at IS NULL FOR UPDATE;
  IF NOT FOUND OR p_trash IS NULL OR NOT (p_sub_account_id = ANY (t.sub_account_ids)) THEN
    RAISE EXCEPTION 'no Sub-account % in this transaction''s reach', p_sub_account_id USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (v_at IS NOT NULL) = p_trash THEN
    RETURN v_at;
  END IF;
  IF t.sub_account_id IS NOT NULL THEN
    RAISE EXCEPTION 'a Sub-account goes to the trash, or comes back, only from its Account''s scope' USING ERRCODE = 'insufficient_privilege';
  END IF;
  v_at := CASE WHEN p_trash THEN now() END;
  UPDATE public.sub_accounts SET deleted_at = v_at WHERE account_id = t.account_id AND id = p_sub_account_id;
  UPDATE public.client_settings SET deleted_at = v_at WHERE account_id = t.account_id AND sub_account_id = p_sub_account_id;
  RETURN v_at;
END
$$;
REVOKE ALL ON FUNCTION account_trash_sub_account(uuid, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION account_trash_sub_account(uuid, boolean) TO mados_app;
