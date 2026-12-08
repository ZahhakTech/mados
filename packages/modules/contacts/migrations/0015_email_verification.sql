-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE contact_email_checks (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  address text NOT NULL,
  status text NOT NULL CHECK (status IN ('deliverable', 'undeliverable', 'risky', 'unknown')),
  reason text,
  checked_at timestamptz NOT NULL,
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (sub_account_id, account_id, address),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);
ALTER TABLE contact_email_checks ENABLE ROW LEVEL SECURITY;
ALTER TABLE contact_email_checks FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON contact_email_checks TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON contact_email_checks TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT, UPDATE, DELETE ON contact_email_checks TO mados_app;

ALTER TABLE contacts ADD COLUMN email_status text CHECK (email_status IN ('deliverable', 'undeliverable', 'risky', 'unknown'));
ALTER TABLE contacts ADD COLUMN email_checked_at timestamptz;
CREATE INDEX contacts_by_email_status ON contacts (sub_account_id, email_status);

CREATE FUNCTION contacts_email_status_follow() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_check record;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.email IS NOT DISTINCT FROM OLD.email THEN
    RETURN NEW;
  END IF;
  NEW.email_status := NULL;
  NEW.email_checked_at := NULL;
  IF NEW.email IS NOT NULL THEN
    SELECT k.status, k.checked_at INTO v_check FROM public.contact_email_checks k
     WHERE k.sub_account_id = NEW.sub_account_id AND k.account_id = NEW.account_id AND k.address = lower(NEW.email);
    IF FOUND THEN
      NEW.email_status := v_check.status;
      NEW.email_checked_at := v_check.checked_at;
    END IF;
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION contacts_email_status_follow() FROM PUBLIC;

CREATE TRIGGER contacts_email_status_follow BEFORE INSERT OR UPDATE OF email ON contacts
  FOR EACH ROW EXECUTE FUNCTION contacts_email_status_follow();
ALTER TABLE contacts ENABLE ALWAYS TRIGGER contacts_email_status_follow;

CREATE FUNCTION contact_email_checks_reach() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  UPDATE public.contacts c SET email_status = NEW.status, email_checked_at = NEW.checked_at
   WHERE c.sub_account_id = NEW.sub_account_id AND lower(c.email) = NEW.address AND c.account_id = NEW.account_id
     AND (c.email_status IS DISTINCT FROM NEW.status OR c.email_checked_at IS DISTINCT FROM NEW.checked_at);
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION contact_email_checks_reach() FROM PUBLIC;

CREATE TRIGGER contact_email_checks_reach AFTER INSERT OR UPDATE ON contact_email_checks
  FOR EACH ROW EXECUTE FUNCTION contact_email_checks_reach();
ALTER TABLE contact_email_checks ENABLE ALWAYS TRIGGER contact_email_checks_reach;

CREATE FUNCTION contacts_email_checks_forget() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  DELETE FROM public.contact_email_checks k
   WHERE k.sub_account_id = NEW.sub_account_id AND k.account_id = NEW.account_id
     AND k.address IN (
       SELECT lower(o ->> 'value') FROM jsonb_array_elements(OLD.emails) o
       EXCEPT SELECT lower(n ->> 'value') FROM jsonb_array_elements(NEW.emails) n)
     AND NOT EXISTS (
       SELECT 1 FROM public.contact_values v
        WHERE v.sub_account_id = NEW.sub_account_id AND v.account_id = NEW.account_id AND v.kind = 'email'
          AND v.value = k.address AND v.contact_id <> NEW.id);
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION contacts_email_checks_forget() FROM PUBLIC;

CREATE TRIGGER contacts_email_checks_forget AFTER UPDATE OF emails ON contacts
  FOR EACH ROW WHEN (OLD.emails IS DISTINCT FROM NEW.emails)
  EXECUTE FUNCTION contacts_email_checks_forget();
ALTER TABLE contacts ENABLE ALWAYS TRIGGER contacts_email_checks_forget;

ALTER TABLE contact_imports ADD COLUMN verify_status text CHECK (verify_status IN ('pending', 'waiting', 'finished'));
ALTER TABLE contact_imports ADD COLUMN verify_contact_ids uuid[] NOT NULL DEFAULT '{}';
ALTER TABLE contact_imports ADD COLUMN verify_position integer NOT NULL DEFAULT 0;
ALTER TABLE contact_imports ADD COLUMN verify_waiting text;
ALTER TABLE contact_imports ADD COLUMN verify_counts jsonb NOT NULL DEFAULT '{"deliverable": 0, "undeliverable": 0, "risky": 0, "unknown": 0}';
ALTER TABLE contact_imports ADD COLUMN verify_version integer NOT NULL DEFAULT 0;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.contact_email_checks', 'moves', 'The Sub-account''s checks of its Contacts'' emails go with its Contacts.');

INSERT INTO engine.due_tools (tool, why, planned_by) VALUES
  ('contacts.import.verify', 'An import''s email verification going on: its next batch of addresses, or a batch waiting for the Wallet.',
   '{contacts.import.start,contacts.import.verify}');
