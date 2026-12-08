-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE payments.documents ALTER COLUMN shown_pdf DROP NOT NULL;

CREATE OR REPLACE FUNCTION payments.document_frozen() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF (NEW.shown_pdf, NEW.shown_sha256, NEW.template_id, NEW.template_version, NEW.project_id, NEW.project_version, NEW.title, NEW.record_kind, NEW.record_id, NEW.items, NEW.payment, NEW.shown_lines, NEW.shown_values, NEW.sender_role)
     IS DISTINCT FROM (OLD.shown_pdf, OLD.shown_sha256, OLD.template_id, OLD.template_version, OLD.project_id, OLD.project_version, OLD.title, OLD.record_kind, OLD.record_id, OLD.items, OLD.payment, OLD.shown_lines, OLD.shown_values, OLD.sender_role)
     AND NOT (
       OLD.status <> 'completed' AND NEW.status <> 'completed'
       AND (NEW.shown_sha256, NEW.template_id, NEW.template_version, NEW.project_id, NEW.project_version, NEW.title, NEW.record_kind, NEW.record_id, NEW.items, NEW.payment, NEW.shown_lines, NEW.sender_role)
           IS NOT DISTINCT FROM (OLD.shown_sha256, OLD.template_id, OLD.template_version, OLD.project_id, OLD.project_version, OLD.title, OLD.record_kind, OLD.record_id, OLD.items, OLD.payment, OLD.shown_lines, OLD.sender_role)
       AND (NEW.shown_pdf IS NULL OR NEW.shown_pdf IS NOT DISTINCT FROM OLD.shown_pdf)
       AND (NEW.shown_values IS NULL OR NEW.shown_values IS NOT DISTINCT FROM OLD.shown_values)
       AND EXISTS (
         SELECT 1 FROM payments.document_recipients r
           JOIN public.contact_erasures e ON e.sub_account_id = r.sub_account_id AND e.account_id = r.account_id AND e.contact_id = r.contact_id
          WHERE r.sub_account_id = OLD.sub_account_id AND r.account_id = OLD.account_id AND r.document_id = OLD.id)) THEN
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

CREATE OR REPLACE FUNCTION public.payments_forget_erased_documents() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
  AS $$
DECLARE
  v_kept uuid[];
  v_others uuid[];
  v_withdrawn uuid[];
  v_paid uuid[];
  v_blanked uuid[];
  v_document uuid;
BEGIN
  SELECT coalesce(array_agg(d.id) FILTER (WHERE d.status = 'completed'), '{}'),
         coalesce(array_agg(d.id) FILTER (WHERE d.status <> 'completed'), '{}'),
         coalesce(array_agg(d.id) FILTER (WHERE d.status IN ('draft', 'sent', 'awaiting-payment')), '{}')
    INTO v_kept, v_others, v_withdrawn
    FROM payments.documents d
   WHERE d.sub_account_id = NEW.sub_account_id AND d.account_id = NEW.account_id
     AND EXISTS (SELECT 1 FROM payments.document_recipients r
                  WHERE r.sub_account_id = d.sub_account_id AND r.account_id = d.account_id AND r.document_id = d.id AND r.contact_id = NEW.contact_id);
  IF cardinality(v_kept) + cardinality(v_others) = 0 THEN
    RETURN NULL;
  END IF;

  SELECT coalesce(array_agg(i.id), '{}') INTO v_paid
    FROM payments.documents d
    JOIN payments.invoices i ON i.sub_account_id = d.sub_account_id AND i.account_id = d.account_id AND i.id = d.invoice_id
   WHERE d.sub_account_id = NEW.sub_account_id AND d.account_id = NEW.account_id AND d.id = ANY (v_withdrawn)
     AND i.paid_micros + i.processing_micros > 0;

  UPDATE payments.documents d
     SET status = CASE WHEN d.id = ANY (v_withdrawn) THEN 'withdrawn' ELSE d.status END,
         withdraw_reason = CASE WHEN d.id = ANY (v_withdrawn) THEN coalesce(d.withdraw_reason, 'A recipient''s data was erased.') ELSE d.withdraw_reason END,
         shown_pdf = CASE WHEN d.id = ANY (v_others) THEN NULL ELSE d.shown_pdf END,
         shown_values = CASE WHEN d.id = ANY (v_others) THEN NULL ELSE d.shown_values END,
         version = d.version + 1
   WHERE d.sub_account_id = NEW.sub_account_id AND d.account_id = NEW.account_id AND d.id = ANY (v_kept || v_others);
  INSERT INTO payments.document_events (sub_account_id, account_id, id, document_id, contact_id, action, at)
  SELECT NEW.sub_account_id, NEW.account_id, gen_random_uuid(), w, NULL, 'withdrawn', now() FROM unnest(v_withdrawn) AS w;
  FOREACH v_document IN ARRAY v_withdrawn LOOP
    PERFORM engine.cancel_events('payments.document-reminder:' || v_document::text);
  END LOOP;

  UPDATE payments.document_events ev
     SET contact_id = r.id,
         device = CASE WHEN ev.document_id = ANY (v_kept) THEN ev.device END,
         address = CASE WHEN ev.document_id = ANY (v_kept) THEN ev.address END
    FROM payments.document_recipients r
   WHERE ev.sub_account_id = NEW.sub_account_id AND ev.account_id = NEW.account_id AND ev.contact_id = NEW.contact_id
     AND r.sub_account_id = ev.sub_account_id AND r.account_id = ev.account_id AND r.document_id = ev.document_id AND r.contact_id = NEW.contact_id;

  SELECT coalesce(array_agg(r.id), '{}') INTO v_blanked
    FROM payments.document_recipients r
   WHERE r.sub_account_id = NEW.sub_account_id AND r.account_id = NEW.account_id AND r.contact_id = NEW.contact_id AND r.document_id = ANY (v_others);
  PERFORM public.contact_erasure_blank(NEW.sub_account_id, NEW.account_id, NEW.contact_id, v_blanked || v_others);

  UPDATE payments.document_recipients r
     SET contact_id = r.id,
         token = NULL,
         sent_messages = CASE WHEN r.document_id = ANY (v_kept) THEN r.sent_messages END,
         signature = CASE WHEN r.document_id = ANY (v_kept) THEN r.signature END,
         fills = CASE WHEN r.document_id = ANY (v_kept) THEN r.fills END,
         decline_reason = CASE WHEN r.document_id = ANY (v_kept) THEN r.decline_reason END,
         shown_name = CASE WHEN r.document_id = ANY (v_kept) THEN r.shown_name END,
         shown_email = CASE WHEN r.document_id = ANY (v_kept) THEN r.shown_email END,
         version = r.version + 1
   WHERE r.sub_account_id = NEW.sub_account_id AND r.account_id = NEW.account_id AND r.contact_id = NEW.contact_id;

  PERFORM public.contact_erasure_keep(NEW.sub_account_id, NEW.account_id, NEW.contact_id, 'payments', 'signed documents',
    'A completed document is the business''s legal record: its signed PDF, its certificate and the name and email it was signed with stay, linked to no Contact.', v_kept);
  PERFORM public.contact_erasure_keep(NEW.sub_account_id, NEW.account_id, NEW.contact_id, 'payments', 'invoices paid for withdrawn documents',
    'Payment taken: refund it, or keep it as the financial record. Its document was withdrawn by the erasure.', v_paid);
  RETURN NULL;
END
$$;
