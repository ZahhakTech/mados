-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE OR REPLACE FUNCTION account_set_paused(p_sub_account_id uuid, p_paused boolean) RETURNS timestamptz
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_at timestamptz;
  v_room text;
BEGIN
  SELECT s.paused_at INTO v_at FROM public.sub_accounts s
   WHERE s.account_id = t.account_id AND s.id = p_sub_account_id AND s.purged_at IS NULL FOR UPDATE;
  IF NOT FOUND OR p_paused IS NULL THEN
    RAISE EXCEPTION 'no Sub-account % in this transaction''s reach', p_sub_account_id USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (v_at IS NOT NULL) = p_paused THEN
    RETURN NULL;
  END IF;
  IF (p_sub_account_id = ANY (t.sub_account_ids)) IS NOT TRUE THEN
    RAISE EXCEPTION 'no Sub-account % in this transaction''s reach', p_sub_account_id USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_paused THEN
    IF NOT (t.principal_kind = 'provider' OR permissions.caller_may('clients', 'edit') OR permissions.caller_may('client-plans', 'edit')) THEN
      RAISE EXCEPTION 'the caller''s Role does not allow pausing this Sub-account' USING ERRCODE = 'insufficient_privilege';
    END IF;
    v_at := now();
  ELSE
    IF t.sub_account_id IS NOT NULL OR NOT permissions.caller_may('clients', 'edit') THEN
      RAISE EXCEPTION 'a Sub-account is resumed only from its Account''s scope, by a Role that may edit Clients' USING ERRCODE = 'insufficient_privilege';
    END IF;
    v_room := billing.room_refusal(t.account_id);
    IF v_room IS NOT NULL THEN
      RAISE EXCEPTION '%', v_room USING ERRCODE = 'insufficient_privilege';
    END IF;
    v_at := NULL;
  END IF;
  UPDATE public.sub_accounts SET paused_at = v_at WHERE account_id = t.account_id AND id = p_sub_account_id;
  RETURN v_at;
END
$$;

CREATE OR REPLACE FUNCTION account_trash_sub_account(p_sub_account_id uuid, p_trash boolean) RETURNS timestamptz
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
  IF NOT FOUND OR p_trash IS NULL OR (p_sub_account_id = ANY (t.sub_account_ids)) IS NOT TRUE THEN
    RAISE EXCEPTION 'no Sub-account % in this transaction''s reach', p_sub_account_id USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (v_at IS NOT NULL) = p_trash THEN
    RETURN v_at;
  END IF;
  IF t.sub_account_id IS NOT NULL THEN
    RAISE EXCEPTION 'a Sub-account goes to the trash, or comes back, only from its Account''s scope' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT permissions.caller_may('clients', 'delete') THEN
    RAISE EXCEPTION 'the caller''s Role does not allow delete in Clients' USING ERRCODE = 'insufficient_privilege';
  END IF;
  v_at := CASE WHEN p_trash THEN now() END;
  UPDATE public.sub_accounts SET deleted_at = v_at WHERE account_id = t.account_id AND id = p_sub_account_id;
  UPDATE public.client_settings SET deleted_at = v_at WHERE account_id = t.account_id AND sub_account_id = p_sub_account_id;
  RETURN v_at;
END
$$;
