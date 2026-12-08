-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE contacts ADD COLUMN last_activity_at timestamptz;
CREATE INDEX contacts_by_last_activity ON contacts (sub_account_id, last_activity_at);

CREATE FUNCTION contact_activity_type(p_type text) RETURNS boolean
  LANGUAGE sql IMMUTABLE
  SET search_path = pg_catalog, pg_temp
  AS $$ SELECT p_type = ANY (ARRAY[
    'conversations.message.received',
    'conversations.message.sent',
    'conversations.comment.received',
    'conversations.feedback.received',
    'calls.ended',
    'calendars.booking.created',
    'sites.form.submitted',
    'marketing.ad-lead.submitted',
    'payments.payment.succeeded'
  ]) $$;
REVOKE ALL ON FUNCTION contact_activity_type(text) FROM PUBLIC;

CREATE INDEX outbox_events_contact_activity ON outbox_events ((data ->> 'contactId'), account_id, created_at)
  WHERE kind = 'business' AND contact_activity_type(event_type);
CREATE INDEX outbox_events_contact_activity_entry ON outbox_events (account_id, activity_id)
  WHERE kind = 'business' AND contact_activity_type(event_type);

CREATE FUNCTION contacts_activity_recompute(p_account uuid, p_contacts uuid[]) RETURNS void
  LANGUAGE sql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
  UPDATE public.contacts c SET last_activity_at = (
    SELECT max(x.at) FROM (
      SELECT e.created_at AS at FROM public.outbox_events e
      WHERE e.kind = 'business' AND public.contact_activity_type(e.event_type) AND (e.data ->> 'contactId') = c.id::text
        AND e.account_id = c.account_id AND e.sub_account_id = c.sub_account_id
        AND NOT EXISTS (SELECT 1 FROM public.activity_log a WHERE a.account_id = e.account_id AND a.id = e.activity_id AND a.principal_kind = 'import')
        AND NOT EXISTS (SELECT 1 FROM public.activity_log u WHERE u.account_id = e.account_id AND u.undo_of = e.activity_id)
      UNION ALL
      SELECT n.created_at FROM public.record_note_records r
      JOIN public.record_notes n ON n.sub_account_id = r.sub_account_id AND n.account_id = r.account_id AND n.id = r.note_id
      WHERE r.sub_account_id = c.sub_account_id AND r.account_id = c.account_id AND r.record_id = c.id
        AND n.created_by_kind <> 'import' AND n.deleted_at IS NULL) x)
  WHERE c.account_id = p_account AND c.id = ANY (p_contacts) AND c.erased_at IS NULL
$$;
REVOKE ALL ON FUNCTION contacts_activity_recompute(uuid, uuid[]) FROM PUBLIC;

CREATE FUNCTION contacts_activity_from_event() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF NEW.sub_account_id IS NULL OR (NEW.data ->> 'contactId' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') IS NOT TRUE THEN
    RETURN NULL;
  END IF;
  IF EXISTS (SELECT 1 FROM public.activity_log a WHERE a.account_id = NEW.account_id AND a.id = NEW.activity_id AND a.principal_kind = 'import') THEN
    RETURN NULL;
  END IF;
  UPDATE public.contacts c SET last_activity_at = NEW.created_at
  WHERE c.sub_account_id = NEW.sub_account_id AND c.account_id = NEW.account_id AND c.id = (NEW.data ->> 'contactId')::uuid
    AND c.erased_at IS NULL AND (c.last_activity_at IS NULL OR c.last_activity_at < NEW.created_at);
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION contacts_activity_from_event() FROM PUBLIC;

CREATE TRIGGER outbox_events_contact_activity AFTER INSERT ON outbox_events
  FOR EACH ROW WHEN (NEW.kind = 'business' AND contact_activity_type(NEW.event_type))
  EXECUTE FUNCTION contacts_activity_from_event();

CREATE FUNCTION contacts_activity_from_undo() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_contacts uuid[];
BEGIN
  SELECT array_agg(DISTINCT (e.data ->> 'contactId')::uuid) INTO v_contacts FROM public.outbox_events e
  WHERE e.account_id = NEW.account_id AND e.activity_id = NEW.undo_of AND e.kind = 'business' AND public.contact_activity_type(e.event_type)
    AND e.data ->> 'contactId' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  IF v_contacts IS NOT NULL THEN
    PERFORM public.contacts_activity_recompute(NEW.account_id, v_contacts);
  END IF;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION contacts_activity_from_undo() FROM PUBLIC;

CREATE TRIGGER activity_log_contact_activity AFTER INSERT ON activity_log
  FOR EACH ROW WHEN (NEW.undo_of IS NOT NULL)
  EXECUTE FUNCTION contacts_activity_from_undo();

CREATE FUNCTION contacts_activity_from_note_link() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  UPDATE public.contacts c SET last_activity_at = n.created_at
  FROM public.record_notes n
  WHERE n.sub_account_id = NEW.sub_account_id AND n.account_id = NEW.account_id AND n.id = NEW.note_id
    AND n.created_by_kind <> 'import' AND n.deleted_at IS NULL
    AND c.sub_account_id = NEW.sub_account_id AND c.account_id = NEW.account_id AND c.id = NEW.record_id
    AND c.erased_at IS NULL AND (c.last_activity_at IS NULL OR c.last_activity_at < n.created_at);
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION contacts_activity_from_note_link() FROM PUBLIC;

CREATE TRIGGER record_note_records_contact_activity AFTER INSERT ON record_note_records
  FOR EACH ROW EXECUTE FUNCTION contacts_activity_from_note_link();

CREATE FUNCTION contacts_activity_from_note_change() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_contacts uuid[];
BEGIN
  SELECT array_agg(r.record_id) INTO v_contacts FROM public.record_note_records r
  WHERE r.sub_account_id = NEW.sub_account_id AND r.account_id = NEW.account_id AND r.note_id = NEW.id;
  IF v_contacts IS NOT NULL THEN
    PERFORM public.contacts_activity_recompute(NEW.account_id, v_contacts);
  END IF;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION contacts_activity_from_note_change() FROM PUBLIC;

CREATE TRIGGER record_notes_contact_activity AFTER UPDATE ON record_notes
  FOR EACH ROW WHEN (OLD.deleted_at IS DISTINCT FROM NEW.deleted_at)
  EXECUTE FUNCTION contacts_activity_from_note_change();

UPDATE contacts c SET last_activity_at = x.at
FROM (
  SELECT sub_account_id, account_id, contact_id, max(at) AS at FROM (
    SELECT e.sub_account_id, e.account_id, (e.data ->> 'contactId')::uuid AS contact_id, e.created_at AS at
    FROM outbox_events e
    WHERE e.kind = 'business' AND e.sub_account_id IS NOT NULL AND contact_activity_type(e.event_type)
      AND e.data ->> 'contactId' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      AND NOT EXISTS (SELECT 1 FROM activity_log a WHERE a.account_id = e.account_id AND a.id = e.activity_id AND a.principal_kind = 'import')
      AND NOT EXISTS (SELECT 1 FROM activity_log u WHERE u.account_id = e.account_id AND u.undo_of = e.activity_id)
    UNION ALL
    SELECT r.sub_account_id, r.account_id, r.record_id, n.created_at
    FROM record_note_records r
    JOIN record_notes n ON n.sub_account_id = r.sub_account_id AND n.account_id = r.account_id AND n.id = r.note_id
    WHERE n.created_by_kind <> 'import' AND n.deleted_at IS NULL) a
  GROUP BY 1, 2, 3) x
WHERE c.sub_account_id = x.sub_account_id AND c.account_id = x.account_id AND c.id = x.contact_id AND c.erased_at IS NULL;
