-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE OR REPLACE FUNCTION recovery.brands_apply(p_entry jsonb) RETURNS void
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_account uuid := (p_entry->>'accountId')::uuid;
  v_ref jsonb := coalesce(p_entry->'ref', '{}'::jsonb);
  v_at timestamptz := coalesce((p_entry->>'at')::timestamptz, now());
  v_host text;
  v_brand uuid;
BEGIN
  IF p_entry->>'eventType' IS DISTINCT FROM 'brands.domain.removed' THEN
    RETURN;
  END IF;
  UPDATE public.brand_domains d SET removed_at = v_at, version = d.version + 1
   WHERE d.account_id = v_account AND d.id = (v_ref->>'domainId')::uuid AND d.removed_at IS NULL
  RETURNING d.host, d.brand_id INTO v_host, v_brand;
  IF v_host IS NOT NULL THEN
    UPDATE public.brand_settings s
       SET link_host = CASE WHEN s.link_host = v_host THEN NULL ELSE s.link_host END,
           email_domain = CASE WHEN s.email_domain = v_host THEN NULL ELSE s.email_domain END,
           version = s.version + 1
     WHERE s.account_id = v_account AND s.brand_id = v_brand AND (s.link_host = v_host OR s.email_domain = v_host);
  END IF;
  v_host := coalesce(v_host, v_ref->>'host');
  v_brand := coalesce(v_brand, (v_ref->>'brandId')::uuid);
  IF v_host IS NOT NULL AND v_brand IS NOT NULL THEN
    DELETE FROM identity.clients WHERE account_id = v_account AND brand_id = v_brand AND host = v_host;
    UPDATE identity.hosts SET removed_at = v_at WHERE account_id = v_account AND brand_id = v_brand AND host = v_host AND removed_at IS NULL;
  END IF;
END
$$;
REVOKE ALL ON FUNCTION recovery.brands_apply(jsonb) FROM PUBLIC;
