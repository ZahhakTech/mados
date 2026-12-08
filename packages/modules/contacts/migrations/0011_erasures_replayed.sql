-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION public.contact_erase(p_sub_account uuid, p_account uuid, p_contact uuid, OUT erased timestamptz, OUT record_version bigint)
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
  AS $$
DECLARE
  v_shared record;
  v_files uuid[];
  v_keys text[];
BEGIN
  UPDATE public.contacts SET first_name = 'Erased', last_name = NULL, email = NULL, phone = NULL, emails = '[]', phones = '[]', handles = '[]',
         type = 'lead', city = NULL, company_name = NULL, date_of_birth = NULL, photo_file_id = NULL, address = NULL, time_zone = NULL,
         source = NULL, dnd = '{}'
   WHERE sub_account_id = p_sub_account AND account_id = p_account AND id = p_contact;
  DELETE FROM public.contact_values WHERE sub_account_id = p_sub_account AND account_id = p_account AND contact_id = p_contact;
  SELECT * INTO v_shared FROM public.record_erase_shared(p_sub_account, p_account, p_contact);
  WITH gone AS (
    UPDATE public.owned_files o SET name = 'erased', deleted_at = coalesce(o.deleted_at, now()), version = o.version + 1
     WHERE o.sub_account_id = p_sub_account AND o.account_id = p_account AND o.id IN (
       SELECT d.file_id FROM public.contact_data_exports d WHERE d.sub_account_id = p_sub_account AND d.account_id = p_account AND d.contact_id = p_contact
       UNION ALL
       SELECT e.file_id FROM public.contact_exports e
        WHERE e.sub_account_id = p_sub_account AND e.account_id = p_account AND e.contact_ids @> ARRAY[p_contact] AND e.file_id IS NOT NULL)
     RETURNING o.id, o.storage_key)
  SELECT coalesce(array_agg(id), '{}'), coalesce(array_agg(storage_key), '{}') INTO v_files, v_keys FROM gone;
  IF cardinality(v_keys) > 0 THEN
    UPDATE public.record_file_blobs SET content = '\x'::bytea
     WHERE sub_account_id = p_sub_account AND account_id = p_account AND storage_key = ANY (v_keys);
  END IF;
  UPDATE public.contacts c SET erased_at = now()
   WHERE c.sub_account_id = p_sub_account AND c.account_id = p_account AND c.id = p_contact
   RETURNING c.erased_at INTO erased;
  INSERT INTO public.contact_erasures (sub_account_id, account_id, contact_id, object_ids)
  VALUES (p_sub_account, p_account, p_contact, v_shared.erased_ids || v_files);
  record_version := v_shared.record_version;
END
$$;
REVOKE ALL ON FUNCTION public.contact_erase(uuid, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.contact_erase(uuid, uuid, uuid) TO mados_app;

CREATE FUNCTION recovery.contacts_apply(p_entry jsonb) RETURNS void
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_account uuid := (p_entry ->> 'accountId')::uuid;
  v_sub uuid := (p_entry ->> 'subAccountId')::uuid;
  v_contact uuid := (coalesce(p_entry -> 'ref', '{}'::jsonb) ->> 'contactId')::uuid;
BEGIN
  IF p_entry ->> 'eventType' IS DISTINCT FROM 'contacts.erased' OR v_account IS NULL OR v_sub IS NULL OR v_contact IS NULL THEN
    RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM public.contacts c WHERE c.sub_account_id = v_sub AND c.account_id = v_account AND c.id = v_contact AND c.erased_at IS NULL) THEN
    PERFORM public.contact_erase(v_sub, v_account, v_contact);
  END IF;
END
$$;
REVOKE ALL ON FUNCTION recovery.contacts_apply(jsonb) FROM PUBLIC;

UPDATE recovery.journal_types SET applier = 'recovery.contacts_apply(jsonb)'::regprocedure WHERE event_type = 'contacts.erased';
