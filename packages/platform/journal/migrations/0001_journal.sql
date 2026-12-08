-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE SCHEMA recovery;

CREATE TABLE recovery.journal_types (
  event_type text PRIMARY KEY CHECK (event_type <> ''),
  kind text NOT NULL CHECK (kind IN ('consent-withdrawal', 'erasure', 'revocation')),
  applier regprocedure,
  why text NOT NULL CHECK (btrim(why) <> '')
);
ALTER TABLE recovery.journal_types ENABLE ROW LEVEL SECURITY;
ALTER TABLE recovery.journal_types FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON recovery.journal_types TO mados_migrator USING (true) WITH CHECK (true);

CREATE TABLE recovery.journal (
  account_id uuid NOT NULL,
  seq bigint GENERATED ALWAYS AS IDENTITY,
  id uuid NOT NULL,
  sub_account_id uuid,
  at timestamptz NOT NULL,
  kind text NOT NULL CHECK (kind IN ('consent-withdrawal', 'erasure', 'revocation')),
  event_type text NOT NULL,
  ref jsonb NOT NULL DEFAULT '{}'::jsonb,
  stored_at timestamptz,
  stored_in text CHECK (stored_in IN ('recovery', 'third')),
  replayed_at timestamptz,
  PRIMARY KEY (account_id, seq),
  UNIQUE (account_id, id)
);
CREATE INDEX journal_unstored ON recovery.journal (seq) WHERE stored_at IS NULL;
CREATE INDEX journal_stored ON recovery.journal (seq) WHERE stored_at IS NOT NULL;
ALTER TABLE recovery.journal ENABLE ROW LEVEL SECURITY;
ALTER TABLE recovery.journal FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON recovery.journal TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_own_account ON recovery.journal TO mados_app USING (account_id = tenancy.account_id()) WITH CHECK (account_id = tenancy.account_id());

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('recovery.journal', 'stays', 'What a restore must never undo stays in the journal of the cell and Account it happened in; the bucket copies are what a restore replays.');

CREATE FUNCTION recovery.journal_business_event() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_kind text;
BEGIN
  SELECT t.kind INTO v_kind FROM recovery.journal_types t WHERE t.event_type = NEW.event_type;
  IF v_kind IS NULL THEN
    RETURN NULL;
  END IF;
  INSERT INTO recovery.journal (account_id, id, sub_account_id, at, kind, event_type, ref)
  VALUES (NEW.account_id, NEW.event_id, NEW.sub_account_id, NEW.created_at, v_kind, NEW.event_type, coalesce(NEW.data, '{}'::jsonb))
  ON CONFLICT (account_id, id) DO NOTHING;
  PERFORM set_config('mados.journaled', 'true', true);
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION recovery.journal_business_event() FROM PUBLIC;

CREATE TRIGGER outbox_events_journal AFTER INSERT ON public.outbox_events
  FOR EACH ROW WHEN (NEW.kind = 'business' AND NEW.event_type IS NOT NULL)
  EXECUTE FUNCTION recovery.journal_business_event();

CREATE FUNCTION recovery.stored(p_account uuid, p_id uuid) RETURNS boolean
  LANGUAGE sql STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$ SELECT EXISTS (SELECT 1 FROM recovery.journal j WHERE j.account_id = p_account AND j.id = p_id AND j.stored_at IS NOT NULL) $$;
REVOKE ALL ON FUNCTION recovery.stored(uuid, uuid) FROM PUBLIC;

CREATE FUNCTION recovery.replay_entry(p_entry jsonb) RETURNS text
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
  INSERT INTO recovery.journal (account_id, id, sub_account_id, at, kind, event_type, ref, stored_at, stored_in, replayed_at)
  VALUES (v_account, v_id, nullif(p_entry->>'subAccountId', '')::uuid, (p_entry->>'at')::timestamptz, p_entry->>'kind', p_entry->>'eventType',
          coalesce(p_entry->'ref', '{}'::jsonb), now(), coalesce(p_entry->>'storedIn', 'recovery'), now());
  SELECT t.applier INTO v_applier FROM recovery.journal_types t WHERE t.event_type = p_entry->>'eventType';
  IF v_applier IS NOT NULL THEN
    EXECUTE format('SELECT %s($1)', v_applier::text) USING p_entry;
  END IF;
  RETURN 'applied';
END
$$;
REVOKE ALL ON FUNCTION recovery.replay_entry(jsonb) FROM PUBLIC;

INSERT INTO recovery.journal_types (event_type, kind, why) VALUES
  ('consent.withdrawn', 'consent-withdrawal', 'A withdrawn consent stays withdrawn: no restore may send to that person again.'),
  ('email.unsubscribed', 'consent-withdrawal', 'An unsubscribe stays: no restore may email that address again.'),
  ('contacts.erased', 'erasure', 'An erased Contact stays erased: a restore erases it again before anything is shown.'),
  ('apps.uninstalled', 'revocation', 'An uninstalled App stays uninstalled: its credential and clients never come back with a restore.'),
  ('sites.domain.removed', 'revocation', 'A removed domain stays removed: it never serves again after a restore without being verified.');
