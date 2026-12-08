-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE OR REPLACE FUNCTION recovery.replay_entry(p_entry jsonb) RETURNS text
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_account uuid := (p_entry->>'accountId')::uuid;
  v_id uuid := (p_entry->>'id')::uuid;
  v_applier regprocedure;
BEGIN
  IF v_account IS NULL OR v_id IS NULL OR coalesce(p_entry->>'eventType', '') = '' THEN
    RAISE EXCEPTION 'a journal entry names its Account, id and event type' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF EXISTS (SELECT 1 FROM recovery.journal j WHERE j.account_id = v_account AND j.id = v_id) THEN
    RETURN 'skipped';
  END IF;
  SELECT t.applier INTO v_applier FROM recovery.journal_types t WHERE t.event_type = p_entry->>'eventType';
  IF v_applier IS NULL THEN
    RETURN 'unapplied';
  END IF;
  INSERT INTO recovery.journal (account_id, id, sub_account_id, at, kind, event_type, ref, stored_at, stored_in, replayed_at)
  VALUES (v_account, v_id, nullif(p_entry->>'subAccountId', '')::uuid, (p_entry->>'at')::timestamptz, p_entry->>'kind', p_entry->>'eventType',
          coalesce(p_entry->'ref', '{}'::jsonb), now(), coalesce(p_entry->>'storedIn', 'recovery'), now());
  EXECUTE format('SELECT %s($1)', v_applier::oid::regproc::text) USING p_entry;
  RETURN 'applied';
END
$$;
REVOKE ALL ON FUNCTION recovery.replay_entry(jsonb) FROM PUBLIC;
