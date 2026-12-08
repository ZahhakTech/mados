-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

GRANT UPDATE (contact_id, device, address) ON payments.document_events TO mados_app;

CREATE FUNCTION payments.document_event_stands() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF (NEW.id, NEW.document_id, NEW.action, NEW.at, NEW.seen_sha256, NEW.contact_id, NEW.device, NEW.address)
     IS NOT DISTINCT FROM (OLD.id, OLD.document_id, OLD.action, OLD.at, OLD.seen_sha256, OLD.contact_id, OLD.device, OLD.address) THEN
    RETURN NEW;
  END IF;
  IF (NEW.id, NEW.document_id, NEW.action, NEW.at, NEW.seen_sha256) IS DISTINCT FROM (OLD.id, OLD.document_id, OLD.action, OLD.at, OLD.seen_sha256)
     OR OLD.contact_id IS NULL
     OR NOT EXISTS (SELECT 1 FROM public.contact_erasures e WHERE e.sub_account_id = OLD.sub_account_id AND e.account_id = OLD.account_id AND e.contact_id = OLD.contact_id)
     OR (NEW.contact_id IS DISTINCT FROM OLD.contact_id AND NOT EXISTS (
           SELECT 1 FROM payments.document_recipients r
            WHERE r.sub_account_id = OLD.sub_account_id AND r.account_id = OLD.account_id AND r.document_id = OLD.document_id
              AND r.id = NEW.contact_id AND r.contact_id = OLD.contact_id))
     OR (NEW.device IS NOT NULL AND NEW.device IS DISTINCT FROM OLD.device)
     OR (NEW.address IS NOT NULL AND NEW.address IS DISTINCT FROM OLD.address)
     OR ((NEW.device, NEW.address) IS DISTINCT FROM (OLD.device, OLD.address) AND EXISTS (
           SELECT 1 FROM payments.documents d
            WHERE d.sub_account_id = OLD.sub_account_id AND d.account_id = OLD.account_id AND d.id = OLD.document_id AND d.status = 'completed')) THEN
    RAISE EXCEPTION 'A document''s history is only ever added to.' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION payments.document_event_stands() FROM PUBLIC;
CREATE TRIGGER document_event_stands BEFORE UPDATE ON payments.document_events FOR EACH ROW EXECUTE FUNCTION payments.document_event_stands();

CREATE OR REPLACE FUNCTION payments.document_signature_stands() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF (NEW.document_id, NEW.contact_id, NEW.role, NEW.field_role, NEW.shown_name, NEW.shown_email) IS NOT DISTINCT FROM (OLD.document_id, OLD.contact_id, OLD.role, OLD.field_role, OLD.shown_name, OLD.shown_email)
     AND (OLD.status NOT IN ('signed', 'declined')
          OR (NEW.status, NEW.signature, NEW.signed_at, NEW.decline_reason, NEW.sign_order, NEW.deleted_at, NEW.fills) IS NOT DISTINCT FROM (OLD.status, OLD.signature, OLD.signed_at, OLD.decline_reason, OLD.sign_order, OLD.deleted_at, OLD.fills)) THEN
    RETURN NEW;
  END IF;
  IF NEW.contact_id IN (OLD.contact_id, OLD.id)
     AND (NEW.document_id, NEW.role, NEW.field_role, NEW.status, NEW.signed_at, NEW.sign_order, NEW.deleted_at) IS NOT DISTINCT FROM (OLD.document_id, OLD.role, OLD.field_role, OLD.status, OLD.signed_at, OLD.sign_order, OLD.deleted_at)
     AND (NEW.shown_name IS NULL OR NEW.shown_name IS NOT DISTINCT FROM OLD.shown_name)
     AND (NEW.shown_email IS NULL OR NEW.shown_email IS NOT DISTINCT FROM OLD.shown_email)
     AND (NEW.signature IS NULL OR NEW.signature IS NOT DISTINCT FROM OLD.signature)
     AND (NEW.fills IS NULL OR NEW.fills IS NOT DISTINCT FROM OLD.fills)
     AND (NEW.decline_reason IS NULL OR NEW.decline_reason IS NOT DISTINCT FROM OLD.decline_reason)
     AND EXISTS (SELECT 1 FROM public.contact_erasures e WHERE e.sub_account_id = OLD.sub_account_id AND e.account_id = OLD.account_id AND e.contact_id = OLD.contact_id)
     AND ((NEW.shown_name, NEW.shown_email, NEW.signature, NEW.fills, NEW.decline_reason) IS NOT DISTINCT FROM (OLD.shown_name, OLD.shown_email, OLD.signature, OLD.fills, OLD.decline_reason)
          OR NOT EXISTS (SELECT 1 FROM payments.documents d
                          WHERE d.sub_account_id = OLD.sub_account_id AND d.account_id = OLD.account_id AND d.id = OLD.document_id AND d.status = 'completed')) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'A signature or a decline stands as given.' USING ERRCODE = 'check_violation';
END
$$;
REVOKE ALL ON FUNCTION payments.document_signature_stands() FROM PUBLIC;

CREATE FUNCTION public.payments_forget_erased_documents() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
  AS $$
DECLARE
  v_kept uuid[];
  v_others uuid[];
  v_withdrawn uuid[];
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

  UPDATE payments.documents d
     SET status = CASE WHEN d.id = ANY (v_withdrawn) THEN 'withdrawn' ELSE d.status END,
         withdraw_reason = CASE WHEN d.id = ANY (v_withdrawn) THEN coalesce(d.withdraw_reason, 'A recipient''s data was erased.') ELSE d.withdraw_reason END,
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
  PERFORM public.contact_erasure_blank(NEW.sub_account_id, NEW.account_id, NEW.contact_id, v_blanked);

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
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION public.payments_forget_erased_documents() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.payments_forget_erased_documents() TO mados_app;

CREATE TRIGGER payments_forget_erased_documents AFTER INSERT ON public.contact_erasures
  FOR EACH ROW EXECUTE FUNCTION public.payments_forget_erased_documents();
