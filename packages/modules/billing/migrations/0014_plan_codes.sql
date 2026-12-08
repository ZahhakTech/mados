-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE billing.plans ADD COLUMN code_sha256 text;

CREATE FUNCTION billing.plan_code_held() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_hash text;
  v_given text := nullif(current_setting('billing.plan_code', true), '');
BEGIN
  IF NEW.plan_id IS NULL OR (TG_OP = 'UPDATE' AND NEW.plan_id IS NOT DISTINCT FROM OLD.plan_id) THEN
    RETURN NEW;
  END IF;
  SELECT code_sha256 INTO v_hash FROM billing.plans WHERE id = NEW.plan_id;
  IF v_hash IS NOT NULL AND (v_given IS NULL OR encode(sha256(convert_to(v_given, 'UTF8')), 'hex') <> v_hash) THEN
    RAISE EXCEPTION 'this Plan is not on offer: it starts only with its code' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION billing.plan_code_held() FROM PUBLIC;
CREATE TRIGGER accounts_plan_code BEFORE INSERT OR UPDATE OF plan_id ON billing.accounts FOR EACH ROW EXECUTE FUNCTION billing.plan_code_held();
