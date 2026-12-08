-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE recovery.journal_types ADD COLUMN proof regprocedure;

CREATE OR REPLACE FUNCTION recovery.journal_business_event() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_kind text;
  v_proof regprocedure;
  v_proved boolean;
BEGIN
  SELECT t.kind, t.proof INTO v_kind, v_proof FROM recovery.journal_types t WHERE t.event_type = NEW.event_type;
  IF v_kind IS NULL THEN
    RETURN NULL;
  END IF;
  IF v_proof IS NOT NULL AND tenancy.account_id() IS NOT NULL THEN
    EXECUTE format('SELECT %s($1)', v_proof::oid::regproc::text) INTO v_proved
      USING jsonb_build_object('v', 1, 'id', NEW.event_id, 'at', NEW.created_at, 'accountId', NEW.account_id, 'subAccountId', NEW.sub_account_id,
                               'kind', v_kind, 'eventType', NEW.event_type, 'ref', coalesce(NEW.data, '{}'::jsonb));
    IF v_proved IS NOT TRUE THEN
      RAISE WARNING 'recovery journal: % event % reports a change this transaction did not make; not journaled', NEW.event_type, NEW.event_id;
      RETURN NULL;
    END IF;
  END IF;
  INSERT INTO recovery.journal (account_id, id, sub_account_id, at, kind, event_type, ref)
  VALUES (NEW.account_id, NEW.event_id, NEW.sub_account_id, NEW.created_at, v_kind, NEW.event_type, coalesce(NEW.data, '{}'::jsonb))
  ON CONFLICT (account_id, id) DO NOTHING;
  PERFORM set_config('mados.journaled', 'true', true);
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION recovery.journal_business_event() FROM PUBLIC;
