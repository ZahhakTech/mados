-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE billing.sub_account_off (
  account_id uuid NOT NULL,
  sub_account_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('paused', 'trash')),
  since timestamptz NOT NULL,
  until timestamptz,
  PRIMARY KEY (sub_account_id, kind, since)
);
ALTER TABLE billing.sub_account_off ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing.sub_account_off FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON billing.sub_account_off TO mados_migrator USING (true) WITH CHECK (true);

CREATE FUNCTION billing.note_off() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_kind text;
  v_old timestamptz;
  v_new timestamptz;
BEGIN
  FOREACH v_kind IN ARRAY ARRAY['paused', 'trash'] LOOP
    IF v_kind = 'paused' THEN
      v_old := OLD.paused_at;
      v_new := NEW.paused_at;
    ELSE
      v_old := OLD.deleted_at;
      v_new := NEW.deleted_at;
    END IF;
    IF v_old IS NULL AND v_new IS NOT NULL THEN
      INSERT INTO billing.sub_account_off (account_id, sub_account_id, kind, since)
        VALUES (NEW.account_id, NEW.id, v_kind, v_new) ON CONFLICT DO NOTHING;
    ELSIF v_old IS NOT NULL AND v_new IS NULL THEN
      UPDATE billing.sub_account_off SET until = now()
       WHERE sub_account_id = NEW.id AND kind = v_kind AND until IS NULL;
      IF NOT FOUND THEN
        INSERT INTO billing.sub_account_off (account_id, sub_account_id, kind, since, until)
          VALUES (NEW.account_id, NEW.id, v_kind, v_old, now()) ON CONFLICT DO NOTHING;
      END IF;
    END IF;
  END LOOP;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION billing.note_off() FROM PUBLIC;

CREATE TRIGGER billing_note_off AFTER UPDATE OF paused_at, deleted_at ON public.sub_accounts
  FOR EACH ROW WHEN (OLD.paused_at IS DISTINCT FROM NEW.paused_at OR OLD.deleted_at IS DISTINCT FROM NEW.deleted_at)
  EXECUTE FUNCTION billing.note_off();
