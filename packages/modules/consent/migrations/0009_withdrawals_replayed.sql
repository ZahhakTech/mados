-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION recovery.consent_apply(p_entry jsonb) RETURNS void
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_account uuid := (p_entry ->> 'accountId')::uuid;
  e jsonb;
BEGIN
  FOR e IN SELECT x FROM jsonb_array_elements(coalesce(p_entry -> 'ref' -> 'entries', '[]'::jsonb)) AS t(x) LOOP
    INSERT INTO public.consent_entries (account_id, id, sending_business_id, recorded_in, contact_id, kind, destination, destination_hash, channel, purpose,
        source, at, time_zone, recorded_by_kind, recorded_by_id, copy_of)
      SELECT v_account, (e ->> 'id')::uuid, (e ->> 'sendingBusinessId')::uuid, (e ->> 'recordedIn')::uuid, (e ->> 'contactId')::uuid, e ->> 'kind', NULL,
             e ->> 'destinationHash', e ->> 'channel', e ->> 'purpose', coalesce(nullif(e ->> 'source', ''), 'recovery'), (e ->> 'at')::timestamptz,
             coalesce(nullif(e ->> 'timeZone', ''), 'UTC'), coalesce(nullif(e ->> 'recordedByKind', ''), 'system'), coalesce(nullif(e ->> 'recordedById', ''), 'recovery'),
             (e ->> 'copyOf')::uuid
       WHERE EXISTS (SELECT 1 FROM public.sending_businesses b WHERE b.account_id = v_account AND b.id = (e ->> 'sendingBusinessId')::uuid)
      ON CONFLICT (account_id, id) DO NOTHING;
  END LOOP;
END
$$;
REVOKE ALL ON FUNCTION recovery.consent_apply(jsonb) FROM PUBLIC;

UPDATE recovery.journal_types SET applier = 'recovery.consent_apply(jsonb)'::regprocedure WHERE event_type = 'consent.withdrawn';
