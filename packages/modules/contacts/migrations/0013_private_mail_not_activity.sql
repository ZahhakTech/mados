-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION contact_activity_private(p_sub uuid, p_account uuid, p_type text, p_data jsonb) RETURNS boolean
  LANGUAGE plpgsql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF p_type IS DISTINCT FROM 'conversations.message.received' OR (p_data ->> 'messageId' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') IS NOT TRUE THEN
    RETURN false;
  END IF;
  RETURN EXISTS (
    SELECT 1 FROM public.messages m
    JOIN public.email_mailboxes b ON b.sub_account_id = m.sub_account_id AND b.account_id = m.account_id AND b.id = m.mailbox_id
    WHERE m.sub_account_id = p_sub AND m.account_id = p_account AND m.id = (p_data ->> 'messageId')::uuid
      AND m.author_kind IS NULL AND b.visibility = 'private');
END
$$;
REVOKE ALL ON FUNCTION contact_activity_private(uuid, uuid, text, jsonb) FROM PUBLIC;

CREATE OR REPLACE FUNCTION contacts_activity_recompute(p_account uuid, p_contacts uuid[]) RETURNS void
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
        AND NOT public.contact_activity_private(e.sub_account_id, e.account_id, e.event_type, e.data)
      UNION ALL
      SELECT n.created_at FROM public.record_note_records r
      JOIN public.record_notes n ON n.sub_account_id = r.sub_account_id AND n.account_id = r.account_id AND n.id = r.note_id
      WHERE r.sub_account_id = c.sub_account_id AND r.account_id = c.account_id AND r.record_id = c.id
        AND n.created_by_kind <> 'import' AND n.deleted_at IS NULL) x)
  WHERE c.account_id = p_account AND c.id = ANY (p_contacts) AND c.erased_at IS NULL
$$;

CREATE OR REPLACE FUNCTION contacts_activity_from_event() RETURNS trigger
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
  IF public.contact_activity_private(NEW.sub_account_id, NEW.account_id, NEW.event_type, NEW.data) THEN
    RETURN NULL;
  END IF;
  UPDATE public.contacts c SET last_activity_at = NEW.created_at
  WHERE c.sub_account_id = NEW.sub_account_id AND c.account_id = NEW.account_id AND c.id = (NEW.data ->> 'contactId')::uuid
    AND c.erased_at IS NULL AND (c.last_activity_at IS NULL OR c.last_activity_at < NEW.created_at);
  RETURN NULL;
END
$$;

DO $$
DECLARE
  r record;
BEGIN
  IF to_regclass('public.messages') IS NULL OR to_regclass('public.email_mailboxes') IS NULL THEN
    RETURN;
  END IF;
  FOR r IN
    SELECT e.account_id, array_agg(DISTINCT (e.data ->> 'contactId')::uuid) AS ids FROM public.outbox_events e
    WHERE e.kind = 'business' AND e.event_type = 'conversations.message.received' AND public.contact_activity_type(e.event_type)
      AND e.data ->> 'contactId' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      AND public.contact_activity_private(e.sub_account_id, e.account_id, e.event_type, e.data)
    GROUP BY e.account_id
  LOOP
    PERFORM public.contacts_activity_recompute(r.account_id, r.ids);
  END LOOP;
END
$$;
