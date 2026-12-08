-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE opportunities ADD COLUMN status_changed_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE opportunities ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();

UPDATE opportunities o SET status_changed_at = coalesce(o.closed_on::timestamp AT TIME ZONE 'UTC', r.created_at)
FROM records r
WHERE r.sub_account_id = o.sub_account_id AND r.account_id = o.account_id AND r.id = o.id;

UPDATE opportunities o SET updated_at = greatest(r.created_at, o.stage_entered_at, o.status_changed_at)
FROM records r
WHERE r.sub_account_id = o.sub_account_id AND r.account_id = o.account_id AND r.id = o.id;

CREATE INDEX opportunities_by_stage_entered ON opportunities (sub_account_id, stage_entered_at);
CREATE INDEX opportunities_by_status_changed ON opportunities (sub_account_id, status_changed_at);
CREATE INDEX opportunities_by_updated ON opportunities (sub_account_id, updated_at);

CREATE FUNCTION opportunities_follow_record_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  UPDATE public.opportunities o SET updated_at = now()
  WHERE o.sub_account_id = NEW.sub_account_id AND o.account_id = NEW.account_id AND o.id = NEW.id
    AND o.updated_at IS DISTINCT FROM now();
  RETURN NULL;
END
$$;
CREATE TRIGGER opportunities_follow_record_change AFTER UPDATE OF version, deleted_at ON records
  FOR EACH ROW WHEN (NEW.kind = 'opportunity' AND (OLD.version, OLD.deleted_at) IS DISTINCT FROM (NEW.version, NEW.deleted_at))
  EXECUTE FUNCTION opportunities_follow_record_change();
