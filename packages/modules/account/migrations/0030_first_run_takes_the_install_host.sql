-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION accounts_first_run_take_host(OUT taken_host text)
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_made uuid[] := tenancy.created();
  v_host text;
  v_install_brand uuid;
  v_brand uuid;
BEGIN
  IF v_made IS NULL OR t.principal_kind IS DISTINCT FROM 'visitor' OR t.principal_id NOT LIKE 'host:%' OR t.on_behalf_of IS NOT NULL
     OR t.account_id IS DISTINCT FROM v_made[1] OR t.sub_account_id IS NOT NULL
     OR NOT permissions.caller_may_tool('accounts.first-run')
     OR NOT EXISTS (SELECT 1 FROM public.account_creations c WHERE c.account_id = v_made[2] AND c.id = v_made[1] AND c.made_by = 'first-run') THEN
    RAISE EXCEPTION 'only the first run that just made the Account takes the host it ran on' USING ERRCODE = 'insufficient_privilege';
  END IF;
  v_host := substring(t.principal_id FROM '^host:(.+):[0-9a-f]{32}$');
  IF v_host IS NULL THEN
    RETURN;
  END IF;
  SELECT h.brand_id INTO v_install_brand FROM identity.hosts h
   WHERE h.account_id = v_made[2] AND h.host = v_host AND h.kind = 'app' AND h.removed_at IS NULL
   FOR UPDATE;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  SELECT b.id INTO v_brand FROM public.brands b WHERE b.account_id = v_made[1] AND b.is_default;
  IF v_brand IS NULL OR EXISTS (SELECT 1 FROM public.brand_settings s WHERE s.account_id = v_made[1] AND s.brand_id = v_brand) THEN
    RAISE EXCEPTION 'the first run takes the host before the new Brand has settings' USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE public.brand_settings s SET neutral_host = replace(s.brand_id::text, '-', '') || '.install.invalid'
   WHERE s.account_id = v_made[2] AND s.neutral_host = v_host;
  DELETE FROM identity.clients c WHERE c.account_id = v_made[2] AND c.brand_id = v_install_brand AND c.host = v_host;
  UPDATE identity.hosts h SET removed_at = now()
   WHERE h.account_id = v_made[2] AND h.brand_id = v_install_brand AND h.host = v_host AND h.removed_at IS NULL;
  INSERT INTO public.brand_settings (account_id, brand_id, neutral_host) VALUES (v_made[1], v_brand, v_host);
  taken_host := v_host;
END
$$;
REVOKE ALL ON FUNCTION accounts_first_run_take_host() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION accounts_first_run_take_host() TO mados_app;
