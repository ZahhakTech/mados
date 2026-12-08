-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE INDEX objects_calls_by_start ON phone.objects (account_id, sub_account_id, (data ->> 'startedAt')) WHERE kind = 'call';

INSERT INTO engine.due_tools (tool, why, planned_by) VALUES
  ('phone.warnings.check', 'The Account''s hourly check of its Sub-accounts'' text error and opt-out rates against its warning levels, emailing its chosen addresses once per crossing.', '{phone.warnings.update}');

ALTER TABLE phone.objects ADD COLUMN changes jsonb;

CREATE FUNCTION phone.objects_changes() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    NEW.changes := OLD.changes;
    IF NEW.data IS NOT DISTINCT FROM OLD.data AND (NEW.deleted_at IS NULL) = (OLD.deleted_at IS NULL) THEN
      RETURN NEW;
    END IF;
  ELSE
    NEW.changes := NULL;
  END IF;
  NEW.changes := COALESCE(NEW.changes, '[]'::jsonb)
    || jsonb_build_array(jsonb_build_object('at', now(), 'data', CASE WHEN NEW.deleted_at IS NULL THEN NEW.data END));
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION phone.objects_changes() FROM PUBLIC;
CREATE TRIGGER objects_changes BEFORE INSERT OR UPDATE ON phone.objects
  FOR EACH ROW WHEN (NEW.kind = 'client-defaults') EXECUTE FUNCTION phone.objects_changes();
