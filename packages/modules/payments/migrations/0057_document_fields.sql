-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE payments.document_recipients ADD COLUMN field_role text CHECK (field_role IS NULL OR length(field_role) BETWEEN 1 AND 60);
ALTER TABLE payments.document_recipients ADD COLUMN fills jsonb CHECK (fills IS NULL OR jsonb_typeof(fills) = 'object');
ALTER TABLE payments.document_events ADD COLUMN address text CHECK (address IS NULL OR length(address) <= 64);
ALTER TABLE payments.document_recipients ADD COLUMN shown_name text CHECK (shown_name IS NULL OR length(shown_name) <= 200);
ALTER TABLE payments.document_recipients ADD COLUMN shown_email text CHECK (shown_email IS NULL OR length(shown_email) <= 320);

CREATE OR REPLACE FUNCTION payments.document_signature_stands() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF (NEW.document_id, NEW.contact_id, NEW.role, NEW.field_role, NEW.shown_name, NEW.shown_email) IS DISTINCT FROM (OLD.document_id, OLD.contact_id, OLD.role, OLD.field_role, OLD.shown_name, OLD.shown_email)
     OR (OLD.status IN ('signed', 'declined')
         AND (NEW.status, NEW.signature, NEW.signed_at, NEW.decline_reason, NEW.sign_order, NEW.deleted_at, NEW.fills) IS DISTINCT FROM (OLD.status, OLD.signature, OLD.signed_at, OLD.decline_reason, OLD.sign_order, OLD.deleted_at, OLD.fills)) THEN
    RAISE EXCEPTION 'A signature or a decline stands as given.' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION payments.document_signature_stands() FROM PUBLIC;

ALTER TABLE payments.documents ADD COLUMN withdraw_reason text CHECK (withdraw_reason IS NULL OR length(withdraw_reason) <= 2000);
ALTER TABLE payments.documents ADD COLUMN remind_every_days int CHECK (remind_every_days IS NULL OR remind_every_days BETWEEN 1 AND 30);

INSERT INTO engine.due_tools (tool, why, planned_by) VALUES
  ('payments.documents.reminders.run', 'A document''s reminder to whoever has not signed yet, every few days as it was sent with.', '{payments.documents.send}');

ALTER TABLE payments.documents ADD COLUMN sender_role text CHECK (sender_role IS NULL OR length(sender_role) BETWEEN 1 AND 60);
ALTER TABLE payments.documents ADD COLUMN sender_fills jsonb CHECK (sender_fills IS NULL OR jsonb_typeof(sender_fills) = 'object');
ALTER TABLE payments.documents ADD COLUMN sender_signature jsonb;
ALTER TABLE payments.documents ADD COLUMN sender_signed_by text;
ALTER TABLE payments.documents ADD COLUMN sender_signed_at timestamptz;

CREATE OR REPLACE FUNCTION payments.document_frozen() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF (NEW.shown_pdf, NEW.shown_sha256, NEW.template_id, NEW.template_version, NEW.project_id, NEW.project_version, NEW.title, NEW.record_kind, NEW.record_id, NEW.items, NEW.payment, NEW.shown_lines, NEW.shown_values, NEW.sender_role)
     IS DISTINCT FROM (OLD.shown_pdf, OLD.shown_sha256, OLD.template_id, OLD.template_version, OLD.project_id, OLD.project_version, OLD.title, OLD.record_kind, OLD.record_id, OLD.items, OLD.payment, OLD.shown_lines, OLD.shown_values, OLD.sender_role) THEN
    RAISE EXCEPTION 'A document keeps what its recipients were shown: it cannot change once made.' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.sender_signed_at IS NOT NULL
     AND (NEW.sender_fills, NEW.sender_signature, NEW.sender_signed_by, NEW.sender_signed_at) IS DISTINCT FROM (OLD.sender_fills, OLD.sender_signature, OLD.sender_signed_by, OLD.sender_signed_at) THEN
    RAISE EXCEPTION 'A signature or a decline stands as given.' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status = 'completed' AND (
       (NEW.status, NEW.signed_pdf, NEW.sha256, NEW.completed_at, NEW.expires_on, NEW.deleted_at) IS DISTINCT FROM (OLD.status, OLD.signed_pdf, OLD.sha256, OLD.completed_at, OLD.expires_on, OLD.deleted_at)
       OR (OLD.invoice_id IS NOT NULL AND NEW.invoice_id IS DISTINCT FROM OLD.invoice_id)) THEN
    RAISE EXCEPTION 'A completed document is frozen: what was signed cannot change.' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION payments.document_frozen() FROM PUBLIC;
