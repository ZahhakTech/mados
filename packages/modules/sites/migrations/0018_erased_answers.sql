-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION public.sites_forget_erased_words() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
  AS $$
DECLARE
  v_submissions uuid[];
  v_registrants uuid[];
BEGIN
  WITH blanked AS (
    UPDATE public.sites_submissions s SET answers = '{}', contact_id = NULL, device_hash = NULL, client_hash = NULL, version = s.version + 1, updated_at = now()
     WHERE s.sub_account_id = NEW.sub_account_id AND s.account_id = NEW.account_id AND s.contact_id = NEW.contact_id
     RETURNING s.id)
  SELECT coalesce(array_agg(id), '{}') INTO v_submissions FROM blanked;
  UPDATE public.sites_form_emails e SET email = jsonb_set(e.email, '{text}', '""'), status = CASE WHEN e.status = 'waiting' THEN 'closed' ELSE e.status END, decided_at = coalesce(e.decided_at, now())
   WHERE e.sub_account_id = NEW.sub_account_id AND e.account_id = NEW.account_id AND e.submission_id = ANY (v_submissions);
  UPDATE public.sites_form_checkouts c SET answers = '{}', contact_id = NULL, device_hash = NULL, client_hash = NULL, version = c.version + 1
   WHERE c.sub_account_id = NEW.sub_account_id AND c.account_id = NEW.account_id AND c.contact_id = NEW.contact_id;
  WITH blanked AS (
    UPDATE public.sites_webinar_registrants r SET email = 'erased-' || r.id::text || '@erased.invalid', contact_id = NULL, device_hash = NULL,
           token_hash = encode(sha256(convert_to(gen_random_uuid()::text, 'UTF8')), 'hex'), version = r.version + 1
     WHERE r.sub_account_id = NEW.sub_account_id AND r.account_id = NEW.account_id AND r.contact_id = NEW.contact_id
     RETURNING r.id)
  SELECT coalesce(array_agg(id), '{}') INTO v_registrants FROM blanked;
  UPDATE public.sites_webinar_links l SET device_hash = NULL, token_hash = encode(sha256(convert_to(gen_random_uuid()::text, 'UTF8')), 'hex'), version = l.version + 1
   WHERE l.sub_account_id = NEW.sub_account_id AND l.account_id = NEW.account_id AND l.registrant_id = ANY (v_registrants);
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION public.sites_forget_erased_words() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.sites_forget_erased_words() TO mados_app;

CREATE TRIGGER sites_forget_erased_words AFTER INSERT ON public.contact_erasures
  FOR EACH ROW EXECUTE FUNCTION public.sites_forget_erased_words();
