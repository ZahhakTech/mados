-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION tenancy.trash_clock() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_column text := TG_ARGV[0];
  v_old timestamptz;
  v_new timestamptz := (to_jsonb(NEW) ->> v_column)::timestamptz;
BEGIN
  IF pg_has_role(current_user, 'mados_migrator', 'MEMBER') THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    v_old := (to_jsonb(OLD) ->> v_column)::timestamptz;
  END IF;
  IF v_new IS NULL THEN
    RETURN NEW;
  ELSIF v_old IS NULL THEN
    RETURN jsonb_populate_record(NEW, jsonb_build_object(v_column, now()));
  ELSIF abs(extract(epoch FROM v_new - v_old)) < 0.001 THEN
    RETURN jsonb_populate_record(NEW, jsonb_build_object(v_column, v_old));
  END IF;
  RAISE EXCEPTION '%.% is the database''s own clock: it is set when the row goes, and never moves', TG_TABLE_NAME, v_column
    USING ERRCODE = 'insufficient_privilege';
END
$$;
REVOKE ALL ON FUNCTION tenancy.trash_clock() FROM PUBLIC;

CREATE TRIGGER records_trash_clock_new BEFORE INSERT ON public.records
  FOR EACH ROW WHEN (NEW.deleted_at IS NOT NULL) EXECUTE FUNCTION tenancy.trash_clock('deleted_at');
CREATE TRIGGER records_trash_clock BEFORE UPDATE OF deleted_at ON public.records
  FOR EACH ROW WHEN (OLD.deleted_at IS DISTINCT FROM NEW.deleted_at) EXECUTE FUNCTION tenancy.trash_clock('deleted_at');
CREATE TRIGGER sub_accounts_trash_clock_new BEFORE INSERT ON public.sub_accounts
  FOR EACH ROW WHEN (NEW.deleted_at IS NOT NULL) EXECUTE FUNCTION tenancy.trash_clock('deleted_at');
CREATE TRIGGER sub_accounts_trash_clock BEFORE UPDATE OF deleted_at ON public.sub_accounts
  FOR EACH ROW WHEN (OLD.deleted_at IS DISTINCT FROM NEW.deleted_at) EXECUTE FUNCTION tenancy.trash_clock('deleted_at');
CREATE TRIGGER accounts_close_clock_new BEFORE INSERT ON public.accounts
  FOR EACH ROW WHEN (NEW.closed_at IS NOT NULL) EXECUTE FUNCTION tenancy.trash_clock('closed_at');
CREATE TRIGGER accounts_close_clock BEFORE UPDATE OF closed_at ON public.accounts
  FOR EACH ROW WHEN (OLD.closed_at IS DISTINCT FROM NEW.closed_at) EXECUTE FUNCTION tenancy.trash_clock('closed_at');

REVOKE UPDATE ON public.sub_accounts FROM mados_app;
GRANT UPDATE (name, brand_id, paused_at) ON public.sub_accounts TO mados_app;
