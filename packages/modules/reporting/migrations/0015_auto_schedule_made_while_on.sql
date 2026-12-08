-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE report_settings ADD COLUMN switched_on_at timestamptz;
UPDATE report_settings SET switched_on_at = now() WHERE auto_create;

CREATE FUNCTION public.report_settings_switched_on() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF NOT NEW.auto_create THEN
    NEW.switched_on_at := NULL;
  ELSIF TG_OP = 'INSERT' OR NOT OLD.auto_create THEN
    NEW.switched_on_at := now();
  ELSE
    NEW.switched_on_at := OLD.switched_on_at;
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION public.report_settings_switched_on() FROM PUBLIC;
CREATE TRIGGER report_settings_switched_on BEFORE INSERT OR UPDATE ON report_settings FOR EACH ROW EXECUTE FUNCTION public.report_settings_switched_on();
