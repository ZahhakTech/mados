-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE payments.documents ADD COLUMN shown_lines jsonb CHECK (shown_lines IS NULL OR jsonb_typeof(shown_lines) = 'object');
ALTER TABLE payments.documents ADD COLUMN shown_values jsonb CHECK (shown_values IS NULL OR jsonb_typeof(shown_values) = 'object');

CREATE OR REPLACE FUNCTION payments.document_frozen() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF (NEW.shown_pdf, NEW.shown_sha256, NEW.template_id, NEW.template_version, NEW.project_id, NEW.project_version, NEW.title, NEW.record_kind, NEW.record_id, NEW.items, NEW.payment, NEW.shown_lines, NEW.shown_values)
     IS DISTINCT FROM (OLD.shown_pdf, OLD.shown_sha256, OLD.template_id, OLD.template_version, OLD.project_id, OLD.project_version, OLD.title, OLD.record_kind, OLD.record_id, OLD.items, OLD.payment, OLD.shown_lines, OLD.shown_values) THEN
    RAISE EXCEPTION 'A document keeps what its recipients were shown: it cannot change once made.' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status = 'completed' AND (
       (NEW.status, NEW.signed_pdf, NEW.sha256, NEW.completed_at, NEW.expires_on, NEW.deleted_at) IS DISTINCT FROM (OLD.status, OLD.signed_pdf, OLD.sha256, OLD.completed_at, OLD.expires_on, OLD.deleted_at)
       OR (OLD.invoice_id IS NOT NULL AND NEW.invoice_id IS DISTINCT FROM OLD.invoice_id)) THEN
    RAISE EXCEPTION 'A completed document is frozen: what was signed cannot change.' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
