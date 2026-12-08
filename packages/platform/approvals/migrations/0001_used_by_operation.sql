-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE approvals ADD COLUMN used_by_operation text CHECK (used_by_operation <> '');

CREATE FUNCTION approvals_used_by_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
  AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.used_by_operation IS NOT NULL THEN
      RAISE EXCEPTION 'approvals: a new request is used by no operation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.used_by_operation IS DISTINCT FROM OLD.used_by_operation
     AND NOT (OLD.status = 'approved' AND NEW.status = 'used' AND OLD.used_by_operation IS NULL) THEN
    RAISE EXCEPTION 'approvals: the operation that used an approval is set when it is used, and never changes';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER approvals_used_by_guard BEFORE INSERT OR UPDATE ON approvals FOR EACH ROW EXECUTE FUNCTION approvals_used_by_guard();
