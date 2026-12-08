-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE record_links ADD COLUMN from_added_at timestamptz, ADD COLUMN to_added_at timestamptz;
UPDATE record_links l SET from_added_at = f.created_at, to_added_at = t.created_at
  FROM records f, records t
  WHERE f.sub_account_id = l.sub_account_id AND f.account_id = l.account_id AND f.id = l.from_id
    AND t.sub_account_id = l.sub_account_id AND t.account_id = l.account_id AND t.id = l.to_id;
ALTER TABLE record_links ALTER COLUMN from_added_at SET NOT NULL, ALTER COLUMN to_added_at SET NOT NULL;

CREATE FUNCTION record_links_added_at() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  NEW.from_added_at := (SELECT r.created_at FROM public.records r WHERE r.sub_account_id = NEW.sub_account_id AND r.account_id = NEW.account_id AND r.id = NEW.from_id);
  NEW.to_added_at := (SELECT r.created_at FROM public.records r WHERE r.sub_account_id = NEW.sub_account_id AND r.account_id = NEW.account_id AND r.id = NEW.to_id);
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION record_links_added_at() FROM PUBLIC;
CREATE TRIGGER record_links_added_at BEFORE INSERT OR UPDATE OF from_id, to_id, from_added_at, to_added_at ON record_links
  FOR EACH ROW EXECUTE FUNCTION record_links_added_at();
ALTER TABLE record_links ENABLE ALWAYS TRIGGER record_links_added_at;

CREATE INDEX record_links_from_newest ON record_links (sub_account_id, account_id, label_id, from_added_at DESC, from_id DESC) INCLUDE (to_id) WHERE deleted_at IS NULL;
CREATE INDEX record_links_to_newest ON record_links (sub_account_id, account_id, label_id, to_added_at DESC, to_id DESC) INCLUDE (from_id) WHERE deleted_at IS NULL;
