-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE VIEW public.brand_plan_access WITH (security_invoker = true) AS
  SELECT b.account_id, b.id AS brand_id, b.is_default OR f.branding = 'full' AS available,
         f.branding = 'full' AS full_branding,
         f.branding = 'full' OR (b.is_default AND f.branding = 'domains') AS own_domains
    FROM public.brands b JOIN tenancy.account_plan_features f ON f.account_id = b.account_id;
GRANT SELECT ON public.brand_plan_access TO mados_app;

CREATE VIEW public.brand_serving_domains WITH (security_invoker = true) AS
  SELECT d.* FROM public.brand_domains d JOIN public.brand_plan_access p
    ON p.account_id = d.account_id AND p.brand_id = d.brand_id AND p.own_domains;
GRANT SELECT ON public.brand_serving_domains TO mados_app;

CREATE OR REPLACE FUNCTION identity.host_brand(p_host text)
  RETURNS TABLE (account_id uuid, brand_id uuid, kind text, sub_account_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT h.account_id, h.brand_id, h.kind, h.sub_account_id FROM identity.hosts h
     WHERE h.host = p_host AND h.removed_at IS NULL AND (h.sub_account_id IS NOT NULL OR NOT EXISTS (
       SELECT 1 FROM public.brand_domains d
         JOIN public.brand_plan_access p ON p.account_id = d.account_id AND p.brand_id = d.brand_id
        WHERE d.account_id = h.account_id AND d.brand_id = h.brand_id AND d.host = h.host
          AND NOT p.own_domains
          AND d.status = 'verified'
     ))
  $$;
