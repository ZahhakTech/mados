-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE record_links ADD COLUMN primary_from boolean NOT NULL DEFAULT false, ADD COLUMN primary_to boolean NOT NULL DEFAULT false;
UPDATE record_links SET primary_from = (primary_side = 'from'), primary_to = (primary_side = 'to') WHERE primary_side IS NOT NULL;

CREATE FUNCTION record_links_primary_sides() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.primary_from IS NOT DISTINCT FROM OLD.primary_from AND NEW.primary_to IS NOT DISTINCT FROM OLD.primary_to
     AND NEW.primary_side IS DISTINCT FROM OLD.primary_side THEN
    IF NEW.primary_side = 'from' THEN
      NEW.primary_from := true;
    ELSIF NEW.primary_side = 'to' THEN
      NEW.primary_to := true;
    ELSE
      NEW.primary_from := false;
      NEW.primary_to := false;
    END IF;
  ELSIF TG_OP = 'INSERT' AND NEW.primary_side IS NOT NULL AND NOT NEW.primary_from AND NOT NEW.primary_to THEN
    NEW.primary_from := NEW.primary_side = 'from';
    NEW.primary_to := NEW.primary_side = 'to';
  END IF;
  NEW.primary_side := CASE WHEN NEW.primary_from THEN 'from' WHEN NEW.primary_to THEN 'to' END;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION record_links_primary_sides() FROM PUBLIC;
CREATE TRIGGER record_links_primary_sides BEFORE INSERT OR UPDATE OF primary_side, primary_from, primary_to ON record_links
  FOR EACH ROW EXECUTE FUNCTION record_links_primary_sides();
ALTER TABLE record_links ENABLE ALWAYS TRIGGER record_links_primary_sides;

CREATE INDEX record_links_primary_from_side ON record_links (sub_account_id, account_id, from_id) WHERE primary_from AND deleted_at IS NULL;
CREATE INDEX record_links_primary_to_side ON record_links (sub_account_id, account_id, to_id) WHERE primary_to AND deleted_at IS NULL;
