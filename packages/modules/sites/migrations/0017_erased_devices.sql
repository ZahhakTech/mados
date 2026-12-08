-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION public.sites_forget_erased_devices() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
  AS $$
DECLARE
  v_devices text[];
BEGIN
  SELECT coalesce(array_agg(DISTINCT s.device_hash), '{}') INTO v_devices
    FROM public.sites_submissions s
   WHERE s.sub_account_id = NEW.sub_account_id AND s.account_id = NEW.account_id AND s.contact_id = NEW.contact_id AND s.device_hash IS NOT NULL;
  UPDATE public.sites_visits v SET contact_id = NULL, visitor_hash = NULL
   WHERE v.sub_account_id = NEW.sub_account_id AND v.account_id = NEW.account_id
     AND (v.contact_id = NEW.contact_id OR v.visitor_hash = ANY (v_devices));
  UPDATE public.sites_submissions s SET device_hash = NULL
   WHERE s.sub_account_id = NEW.sub_account_id AND s.account_id = NEW.account_id AND s.device_hash = ANY (v_devices);
  UPDATE public.sites_visitor_choices c SET visitor_hash = encode(sha256(convert_to(gen_random_uuid()::text, 'UTF8')), 'hex')
   WHERE c.sub_account_id = NEW.sub_account_id AND c.account_id = NEW.account_id AND c.visitor_hash = ANY (v_devices);
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION public.sites_forget_erased_devices() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.sites_forget_erased_devices() TO mados_app;

CREATE TRIGGER sites_forget_erased_devices AFTER INSERT ON public.contact_erasures
  FOR EACH ROW EXECUTE FUNCTION public.sites_forget_erased_devices();
