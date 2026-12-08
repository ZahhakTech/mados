-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER POLICY app_in_scope ON activity_log
  USING (account_id = tenancy.account_id() AND (
    sub_account_id = ANY (tenancy.sub_account_ids())
    OR (sub_account_id IS NULL AND tenancy.sub_account_id() IS NULL)
    OR (sub_account_id IS NULL AND EXISTS (
      SELECT 1 FROM activity_log_lines l
      WHERE l.account_id = activity_log.account_id AND l.entry_id = activity_log.id
        AND l.sub_account_id = ANY (tenancy.sub_account_ids())))));

DO $migration$
BEGIN
  EXECUTE replace($sql$
    CREATE FUNCTION @schema@.activity_log_lines_outside_scope(p_entry_id uuid) RETURNS boolean
      LANGUAGE sql STABLE
      SECURITY DEFINER
      SET search_path = @schema@, pg_catalog, pg_temp
      AS $body$
        SELECT EXISTS (
          SELECT 1 FROM activity_log_lines l
          WHERE l.account_id = tenancy.account_id() AND l.entry_id = p_entry_id
            AND l.sub_account_id IS NOT NULL AND NOT (l.sub_account_id = ANY (tenancy.sub_account_ids())))
      $body$
  $sql$, '@schema@', quote_ident(current_schema()));

  EXECUTE replace($sql$
    CREATE OR REPLACE FUNCTION @schema@.activity_log_undoes_in_scope() RETURNS trigger
      LANGUAGE plpgsql
      SET search_path = @schema@, pg_catalog, pg_temp
      AS $body$
    DECLARE
      v_account uuid := tenancy.account_id();
      v_class text;
      v_sub uuid;
    BEGIN
      SELECT a.action_class, a.sub_account_id INTO v_class, v_sub
        FROM activity_log a WHERE a.account_id = NEW.account_id AND a.id = NEW.undo_of;
      IF NOT FOUND OR (v_account IS NOT NULL AND NOT (
        v_account = NEW.account_id
        AND (v_sub = ANY (tenancy.sub_account_ids()) OR (v_sub IS NULL AND tenancy.sub_account_id() IS NULL))
        AND NOT activity_log_lines_outside_scope(NEW.undo_of)
      )) THEN
        RAISE EXCEPTION 'Activity log entry % is not in this transaction''s scope', NEW.undo_of
          USING ERRCODE = 'insufficient_privilege';
      END IF;
      IF v_class IS DISTINCT FROM 'reversible' THEN
        RAISE EXCEPTION 'Activity log entry % is not reversible, so nothing undoes it', NEW.undo_of
          USING ERRCODE = 'check_violation';
      END IF;
      RETURN NEW;
    END
    $body$
  $sql$, '@schema@', quote_ident(current_schema()));

  EXECUTE format('REVOKE ALL ON FUNCTION %1$I.activity_log_lines_outside_scope(uuid) FROM PUBLIC', current_schema());
  EXECUTE format('GRANT EXECUTE ON FUNCTION %1$I.activity_log_lines_outside_scope(uuid) TO mados_app', current_schema());
END
$migration$;
