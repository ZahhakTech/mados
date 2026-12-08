-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION public.contact_erasure_is_real() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
  AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.contacts c
     WHERE c.sub_account_id = NEW.sub_account_id AND c.account_id = NEW.account_id AND c.id = NEW.contact_id AND c.erased_at IS NOT NULL
       AND c.first_name IS NOT DISTINCT FROM 'Erased' AND c.last_name IS NULL AND c.email IS NULL AND c.phone IS NULL
       AND c.emails = '[]'::jsonb AND c.phones = '[]'::jsonb AND c.handles = '[]'::jsonb
  ) THEN
    RAISE EXCEPTION 'An erasure is recorded only by erasing the Contact (public.contact_erase).' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION public.contact_erasure_is_real() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.contact_erasure_is_real() TO mados_app;

CREATE TRIGGER contact_erasure_is_real BEFORE INSERT ON public.contact_erasures
  FOR EACH ROW EXECUTE FUNCTION public.contact_erasure_is_real();
