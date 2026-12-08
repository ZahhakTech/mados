-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE message_dispatches ADD COLUMN text_cap integer;

CREATE OR REPLACE FUNCTION public.conversations_text_days_keep() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
  DECLARE
    v_old boolean := false;
    v_new boolean := false;
    v_texts integer;
  BEGIN
    IF TG_OP IN ('UPDATE', 'DELETE') THEN
      v_old := public.conversations_text_counted(OLD.sub_account_id, OLD.account_id, OLD.message_id, OLD.state);
    END IF;
    IF TG_OP IN ('INSERT', 'UPDATE') THEN
      v_new := public.conversations_text_counted(NEW.sub_account_id, NEW.account_id, NEW.message_id, NEW.state);
    END IF;
    IF TG_OP = 'UPDATE' AND v_old AND v_new AND OLD.account_id = NEW.account_id
       AND (OLD.due_at AT TIME ZONE 'UTC')::date = (NEW.due_at AT TIME ZONE 'UTC')::date THEN
      RETURN NULL;
    END IF;
    IF v_old THEN
      UPDATE public.conversations_text_days SET texts = GREATEST(texts - 1, 0)
       WHERE account_id = OLD.account_id AND day = (OLD.due_at AT TIME ZONE 'UTC')::date;
    END IF;
    IF v_new THEN
      INSERT INTO public.conversations_text_days (account_id, day, texts) VALUES (NEW.account_id, (NEW.due_at AT TIME ZONE 'UTC')::date, 1)
        ON CONFLICT (account_id, day) DO UPDATE SET texts = public.conversations_text_days.texts + 1
        RETURNING texts INTO v_texts;
      IF TG_OP = 'INSERT' AND NEW.text_cap IS NOT NULL AND v_texts > NEW.text_cap THEN
        RAISE EXCEPTION 'the texts of % are already at its volume of %', (NEW.due_at AT TIME ZONE 'UTC')::date, NEW.text_cap
          USING ERRCODE = 'serialization_failure';
      END IF;
    END IF;
    RETURN NULL;
  END
  $$;
REVOKE ALL ON FUNCTION public.conversations_text_days_keep() FROM PUBLIC;

DROP TRIGGER message_dispatches_text_days ON message_dispatches;

CREATE CONSTRAINT TRIGGER message_dispatches_text_days
  AFTER INSERT OR DELETE ON message_dispatches
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.conversations_text_days_keep();

CREATE CONSTRAINT TRIGGER message_dispatches_text_days_moved
  AFTER UPDATE OF state, due_at, account_id ON message_dispatches
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  WHEN (OLD.account_id IS DISTINCT FROM NEW.account_id
        OR (OLD.due_at AT TIME ZONE 'UTC')::date IS DISTINCT FROM (NEW.due_at AT TIME ZONE 'UTC')::date
        OR (OLD.state IN ('refused', 'cancelled', 'blocked')) IS DISTINCT FROM (NEW.state IN ('refused', 'cancelled', 'blocked')))
  EXECUTE FUNCTION public.conversations_text_days_keep();
