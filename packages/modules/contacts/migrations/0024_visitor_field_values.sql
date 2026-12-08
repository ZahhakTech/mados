-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE contact_visitor_field_values (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  contact_id uuid NOT NULL,
  field_key text NOT NULL,
  fingerprint text NOT NULL,
  PRIMARY KEY (sub_account_id, account_id, contact_id, field_key, fingerprint),
  FOREIGN KEY (sub_account_id, account_id, contact_id) REFERENCES contacts (sub_account_id, account_id, id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE
);
ALTER TABLE contact_visitor_field_values ENABLE ROW LEVEL SECURITY;
ALTER TABLE contact_visitor_field_values FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON contact_visitor_field_values TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON contact_visitor_field_values TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT ON contact_visitor_field_values TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.contact_visitor_field_values', 'moves', 'Observed field origins belong to the Contact in the Sub-account being handed over.');

CREATE FUNCTION public.forget_contact_visitor_fields() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM public.contact_visitor_field_values
   WHERE sub_account_id = NEW.sub_account_id AND account_id = NEW.account_id AND contact_id = NEW.id;
  RETURN NEW;
END
$$;
CREATE TRIGGER forget_contact_visitor_fields AFTER UPDATE OF erased_at ON contacts
  FOR EACH ROW WHEN (OLD.erased_at IS NULL AND NEW.erased_at IS NOT NULL) EXECUTE FUNCTION public.forget_contact_visitor_fields();
