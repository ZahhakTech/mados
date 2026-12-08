-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE OR REPLACE FUNCTION tenancy.move_accept(p_sub_account_id uuid, p_brand_id uuid, p_action text, p_entry_id uuid)
  RETURNS uuid
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_missing text;
  v_room text;
BEGIN
  IF NOT tenancy.caller_is_account_owner() THEN
    RAISE EXCEPTION 'only an Owner of the receiving Account accepts Sub-account %', p_sub_account_id USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT string_agg(t, ', ' ORDER BY t) INTO v_missing FROM tenancy.tables_without_move_rule() t;
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'A Sub-account cannot move yet: no move rule says what happens to the rows of %', v_missing
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF to_regprocedure('billing.room_refusal(uuid)') IS NOT NULL
     AND EXISTS (SELECT 1 FROM public.sub_accounts s WHERE s.id = p_sub_account_id AND s.paused_at IS NULL AND s.deleted_at IS NULL) THEN
    EXECUTE 'SELECT billing.room_refusal($1)' INTO v_room USING tenancy.account_id();
    IF v_room IS NOT NULL THEN
      RAISE EXCEPTION '%', v_room USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;
  RETURN tenancy.move_accept_rows(p_sub_account_id, p_brand_id, p_action, p_entry_id);
END
$$;
