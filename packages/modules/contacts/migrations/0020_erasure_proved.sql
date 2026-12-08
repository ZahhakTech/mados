-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION public.contact_erasure_recorded(p_sub_account uuid, p_account uuid, p_contact uuid) RETURNS boolean
  LANGUAGE sql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT EXISTS (
      SELECT 1 FROM public.contact_erasures e
       WHERE e.sub_account_id = p_sub_account AND e.account_id = p_account AND e.contact_id = p_contact)
  $$;
REVOKE ALL ON FUNCTION public.contact_erasure_recorded(uuid, uuid, uuid) FROM PUBLIC;

CREATE FUNCTION recovery.contacts_proof(p_entry jsonb) RETURNS boolean
  LANGUAGE plpgsql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_contact text := p_entry -> 'ref' ->> 'contactId';
  v_sub text := p_entry ->> 'subAccountId';
  v_account text := p_entry ->> 'accountId';
  v_uuid constant text := '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
BEGIN
  IF p_entry ->> 'eventType' IS DISTINCT FROM 'contacts.erased'
     OR (v_contact ~ v_uuid AND v_sub ~ v_uuid AND v_account ~ v_uuid) IS NOT TRUE THEN
    RETURN false;
  END IF;
  RETURN public.contact_erasure_recorded(v_sub::uuid, v_account::uuid, v_contact::uuid);
END
$$;
REVOKE ALL ON FUNCTION recovery.contacts_proof(jsonb) FROM PUBLIC;

UPDATE recovery.journal_types SET proof = 'recovery.contacts_proof(jsonb)'::regprocedure WHERE event_type = 'contacts.erased';
