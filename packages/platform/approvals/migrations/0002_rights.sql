-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE approvals ADD COLUMN rights jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(rights) = 'array');

CREATE FUNCTION approvals_rights_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
  AS $$
BEGIN
  IF NEW.rights IS DISTINCT FROM OLD.rights THEN
    RAISE EXCEPTION 'approvals: what a request asks for never changes';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER approvals_rights_guard BEFORE UPDATE ON approvals FOR EACH ROW EXECUTE FUNCTION approvals_rights_guard();
