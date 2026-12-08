-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION public.marketing_forget_erased_ads() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
  AS $$
BEGIN
  UPDATE public.ad_leads l SET answers = '{}'
   WHERE l.sub_account_id = NEW.sub_account_id AND l.account_id = NEW.account_id AND l.contact_id = NEW.contact_id AND l.answers <> '{}';
  UPDATE public.ad_conversions c SET click_id = NULL, version = c.version + 1
   WHERE c.sub_account_id = NEW.sub_account_id AND c.account_id = NEW.account_id AND c.contact_id = NEW.contact_id AND c.click_id IS NOT NULL;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION public.marketing_forget_erased_ads() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.marketing_forget_erased_ads() TO mados_app;

CREATE TRIGGER marketing_forget_erased_ads AFTER INSERT ON public.contact_erasures
  FOR EACH ROW EXECUTE FUNCTION public.marketing_forget_erased_ads();
