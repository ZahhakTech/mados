-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

REVOKE UPDATE (features) ON public.client_settings FROM mados_app;

CREATE FUNCTION public.account_set_client_features(p_sub_account_id uuid, p_features jsonb) RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_features jsonb;
  v_wanted jsonb := coalesce(p_features, '{}'::jsonb);
BEGIN
  IF t.account_id IS NULL OR p_sub_account_id IS NULL OR jsonb_typeof(v_wanted) <> 'object' THEN
    RAISE EXCEPTION 'a Sub-account''s module switches are set inside a tenant transaction, as an object' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_each(v_wanted) f(module, s)
              WHERE jsonb_typeof(f.s) <> 'object' OR jsonb_typeof(f.s -> 'on') <> 'boolean' OR f.s ->> 'setBy' IS NULL OR f.s ->> 'setBy' NOT IN ('account', 'sub-account')) THEN
    RAISE EXCEPTION 'a module switch is {on, setBy} with setBy account or sub-account' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.sub_accounts s WHERE s.account_id = t.account_id AND s.id = p_sub_account_id AND s.id = ANY (t.sub_account_ids)) THEN
    RAISE EXCEPTION 'Sub-account % is not in this transaction''s reach', p_sub_account_id USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT c.features INTO v_features FROM public.client_settings c WHERE c.sub_account_id = p_sub_account_id AND c.account_id = t.account_id FOR UPDATE;
  v_features := coalesce(v_features, '{}'::jsonb);
  IF v_features = v_wanted THEN
    RETURN;
  END IF;
  IF NOT permissions.caller_may('clients', 'edit') THEN
    RAISE EXCEPTION 'only a caller whose Role may edit Sub-accounts switches their modules' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF t.sub_account_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM (SELECT k FROM jsonb_object_keys(v_features) k UNION SELECT k FROM jsonb_object_keys(v_wanted) k) m
     WHERE (v_features -> m.k) IS DISTINCT FROM (v_wanted -> m.k)
       AND ((v_features -> m.k ->> 'setBy') = 'account' OR (v_wanted -> m.k ->> 'setBy') = 'account')
  ) THEN
    RAISE EXCEPTION 'only the Account changes a module switch it set, or sets one as the Account''s' USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE public.client_settings SET features = v_wanted WHERE sub_account_id = p_sub_account_id AND account_id = t.account_id;
END
$$;
REVOKE ALL ON FUNCTION public.account_set_client_features(uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.account_set_client_features(uuid, jsonb) TO mados_app;
