-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE brand_domains DROP CONSTRAINT brand_domains_host_check;
ALTER TABLE brand_domains ADD CONSTRAINT brand_domains_host_check
  CHECK (host = lower(host) AND length(host) <= 253 AND host ~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+([a-z]{2,63}|xn--[a-z0-9-]{1,59})$');

CREATE FUNCTION recovery.brands_apply(p_entry jsonb) RETURNS void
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
END
$$;
REVOKE ALL ON FUNCTION recovery.brands_apply(jsonb) FROM PUBLIC;

INSERT INTO recovery.journal_types (event_type, kind, applier, why) VALUES
  ('brands.domain.removed', 'revocation', 'recovery.brands_apply(jsonb)', 'A removed Brand domain stays removed: it never answers for its Brand again after a restore without being added and verified anew.');
