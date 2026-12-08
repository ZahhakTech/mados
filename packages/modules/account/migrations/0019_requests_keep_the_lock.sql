-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE OR REPLACE FUNCTION public.account_handover_open(p_id uuid, p_sub_account_id uuid, p_to uuid, p_kind text, p_preview jsonb) RETURNS boolean
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_from uuid := tenancy.account_id();
  v_here uuid := tenancy.sub_account_id();
BEGIN
  IF v_from IS NULL THEN
    RAISE EXCEPTION 'no tenant' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT ((p_kind = 'offer' AND v_here IS NULL AND tenancy.caller_is_account_owner())
          OR (p_kind = 'request' AND v_here = p_sub_account_id AND public.account_caller_owns_here())) THEN
    RAISE EXCEPTION 'only an Owner of the Account offers a Sub-account, and only its own Owner asks to move it from inside it' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_kind = 'request' AND EXISTS (SELECT 1 FROM public.account_state s WHERE s.account_id = v_from AND s.handovers_locked) THEN
    RAISE EXCEPTION 'the Account locked handovers, so a move is its to offer' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_to = v_from OR NOT EXISTS (SELECT 1 FROM public.accounts WHERE id = p_to) THEN
    RETURN false;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.sub_accounts WHERE id = p_sub_account_id AND account_id = v_from) THEN
    RAISE EXCEPTION 'Sub-account % is not in this Account', p_sub_account_id USING ERRCODE = 'insufficient_privilege';
  END IF;
  INSERT INTO public.handovers (account_id, id, client_id, from_account_id, to_account_id, kind, status, preview)
    VALUES (v_from, p_id, p_sub_account_id, v_from, p_to, p_kind, 'open', p_preview),
           (p_to, p_id, p_sub_account_id, v_from, p_to, p_kind, 'open', p_preview);
  INSERT INTO public.activity_log (account_id, sub_account_id, id, principal_kind, principal_id, action, action_class, reason)
    VALUES (p_to, NULL, gen_random_uuid(), 'system', 'handover', 'handovers.start', 'irreversible',
            CASE WHEN p_kind = 'offer' THEN 'Another Account offered a Sub-account to this Account' ELSE 'A Sub-account asked to move to this Account' END);
  RETURN true;
END
$$;
