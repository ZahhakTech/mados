-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION recovery.email_apply(p_entry jsonb) RETURNS void
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_account uuid := (p_entry ->> 'accountId')::uuid;
  v_sub uuid := (p_entry ->> 'subAccountId')::uuid;
  v_ref jsonb := coalesce(p_entry -> 'ref', '{}'::jsonb);
BEGIN
  IF v_sub IS NULL OR nullif(v_ref ->> 'suppressionId', '') IS NULL OR nullif(v_ref ->> 'address', '') IS NULL THEN
    RETURN;
  END IF;
  INSERT INTO public.email_suppressions (sub_account_id, account_id, id, address, scope, reason, email_id, at)
    SELECT v_sub, v_account, (v_ref ->> 'suppressionId')::uuid, lower(v_ref ->> 'address'), 'sending-business', 'unsubscribe', NULL,
           coalesce((p_entry ->> 'at')::timestamptz, now())
     WHERE EXISTS (SELECT 1 FROM public.sub_accounts s WHERE s.id = v_sub AND s.account_id = v_account)
    ON CONFLICT (sub_account_id, account_id, id) DO NOTHING;
END
$$;
REVOKE ALL ON FUNCTION recovery.email_apply(jsonb) FROM PUBLIC;

UPDATE recovery.journal_types SET applier = 'recovery.email_apply(jsonb)'::regprocedure WHERE event_type = 'email.unsubscribed';
