-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE sites_phone_codes (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  form_id uuid NOT NULL,
  contact_id uuid,
  phone text NOT NULL CHECK (phone ~ '^\+?[0-9]{6,20}$'),
  code_hash text CHECK (code_hash IS NULL OR code_hash ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz NOT NULL,
  sent_at timestamptz,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, form_id) REFERENCES sites_forms (sub_account_id, account_id, id)
);
CREATE INDEX sites_phone_codes_by_phone ON sites_phone_codes (sub_account_id, form_id, phone, created_at DESC);

ALTER TABLE sites_phone_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE sites_phone_codes FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON sites_phone_codes TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON sites_phone_codes TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT, UPDATE, DELETE ON sites_phone_codes TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.sites_phone_codes', 'moves', 'The phone codes a form texted go with its Sub-account.');

INSERT INTO secrets.plain_columns (relation, column_name, why) VALUES
  ('public.sites_phone_codes', 'code_hash', 'The SHA-256 hash of a texted phone code, compared with the hash of the code a visitor types; the code itself is never stored.');

CREATE OR REPLACE FUNCTION public.sites_forget_erased_words() RETURNS trigger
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
  DELETE FROM public.sites_phone_codes p
   WHERE p.sub_account_id = NEW.sub_account_id AND p.account_id = NEW.account_id AND p.contact_id = NEW.contact_id;
  RETURN NULL;
END
$$;
