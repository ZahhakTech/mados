-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION public.reporting_dims_unnamed(p_dims jsonb, p_contact uuid, p_own boolean) RETURNS jsonb
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT coalesce(pg_catalog.jsonb_object_agg(e.k,
             CASE WHEN e.v = pg_catalog.to_jsonb(p_contact::text) OR (p_own AND e.k IN ('contactId', 'visitorId', 'clickId', 'page')) THEN 'null'::jsonb ELSE e.v END),
           '{}'::jsonb)
      FROM pg_catalog.jsonb_each(p_dims) AS e(k, v)
  $$;
REVOKE ALL ON FUNCTION public.reporting_dims_unnamed(jsonb, uuid, boolean) FROM PUBLIC;

CREATE FUNCTION public.reporting_forget_erased_facts() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_id text := NEW.contact_id::text;
BEGIN
  UPDATE public.metric_facts f SET contact_id = NULL, dims = public.reporting_dims_unnamed(f.dims, NEW.contact_id, true), updated_at = pg_catalog.now()
   WHERE f.sub_account_id = NEW.sub_account_id AND f.account_id = NEW.account_id AND f.contact_id = NEW.contact_id;
  UPDATE public.metric_facts f SET dims = public.reporting_dims_unnamed(f.dims, NEW.contact_id, false),
         id = pg_catalog.replace(f.id, v_id, pg_catalog.gen_random_uuid()::text), updated_at = pg_catalog.now()
   WHERE f.sub_account_id = NEW.sub_account_id AND f.account_id = NEW.account_id
     AND (pg_catalog.strpos(f.id, v_id) > 0 OR pg_catalog.strpos(f.dims::text, v_id) > 0);
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION public.reporting_forget_erased_facts() FROM PUBLIC;

CREATE TRIGGER reporting_forget_erased_facts AFTER INSERT ON public.contact_erasures
  FOR EACH ROW EXECUTE FUNCTION public.reporting_forget_erased_facts();

CREATE FUNCTION public.reporting_fact_of_erased() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF NEW.contact_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.contact_erasures e WHERE e.sub_account_id = NEW.sub_account_id AND e.account_id = NEW.account_id AND e.contact_id = NEW.contact_id
  ) THEN
    NEW.dims := public.reporting_dims_unnamed(NEW.dims, NEW.contact_id, true);
    NEW.contact_id := NULL;
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION public.reporting_fact_of_erased() FROM PUBLIC;

CREATE TRIGGER metric_facts_of_erased BEFORE INSERT OR UPDATE OF contact_id, dims ON public.metric_facts
  FOR EACH ROW EXECUTE FUNCTION public.reporting_fact_of_erased();
