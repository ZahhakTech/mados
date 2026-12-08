-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE OR REPLACE FUNCTION account_make_sub_account(t tenancy.tenant, p_id uuid, p_brand uuid, p_name text, p_time_zone text, p_country text, p_currency text) RETURNS void
  LANGUAGE plpgsql VOLATILE
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_room text;
BEGIN
  IF p_id IS NULL OR btrim(coalesce(p_name, '')) = '' OR NOT EXISTS (SELECT 1 FROM public.brands b WHERE b.account_id = t.account_id AND b.id = p_brand) THEN
    RAISE EXCEPTION 'a Sub-account needs a name and a Brand of its Account' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF EXISTS (SELECT 1 FROM public.accounts a WHERE a.id = t.account_id AND a.kind = 'single-business')
     AND EXISTS (SELECT 1 FROM public.sub_accounts s WHERE s.account_id = t.account_id AND s.purged_at IS NULL) THEN
    RAISE EXCEPTION 'the Account''s Plan holds a single business, and it has one' USING ERRCODE = 'insufficient_privilege';
  END IF;
  v_room := billing.room_refusal(t.account_id);
  IF v_room IS NOT NULL THEN
    RAISE EXCEPTION '%', v_room USING ERRCODE = 'insufficient_privilege';
  END IF;
  INSERT INTO public.sub_accounts (id, account_id, brand_id, name) VALUES (p_id, t.account_id, p_brand, p_name);
  INSERT INTO public.client_settings (sub_account_id, account_id, time_zone, country, currency, created_at) VALUES (p_id, t.account_id, p_time_zone, p_country, p_currency, now());
END
$$;
REVOKE ALL ON FUNCTION account_make_sub_account(tenancy.tenant, uuid, uuid, text, text, text, text) FROM PUBLIC;

CREATE FUNCTION account_set_paused(p_sub_account_id uuid, p_paused boolean) RETURNS timestamptz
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
  IF NOT (p_sub_account_id = ANY (t.sub_account_ids)) THEN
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
REVOKE ALL ON FUNCTION account_set_paused(uuid, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION account_set_paused(uuid, boolean) TO mados_app;

REVOKE UPDATE (paused_at) ON public.sub_accounts FROM mados_app;
