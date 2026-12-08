-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

DO $migration$
BEGIN
  EXECUTE replace($sql$
    CREATE FUNCTION @schema@.activity_log_undoes_in_scope() RETURNS trigger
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
END
$migration$;

CREATE TRIGGER activity_log_undoes_in_scope
  BEFORE INSERT ON activity_log
  FOR EACH ROW WHEN (NEW.undo_of IS NOT NULL)
  EXECUTE FUNCTION activity_log_undoes_in_scope();
