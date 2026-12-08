-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

DO $migration$
BEGIN
  EXECUTE replace($sql$
    CREATE FUNCTION @schema@.activity_relation_without_secrets(p_relation text, p_state jsonb) RETURNS jsonb
      LANGUAGE plpgsql STABLE
      SECURITY DEFINER
      SET search_path = @schema@, pg_catalog, pg_temp
      AS $body$
    DECLARE
      v_column text;
    BEGIN
      IF p_relation IS NULL OR p_state IS NULL OR jsonb_typeof(p_state) <> 'object' THEN
        RETURN p_state;
      END IF;
      FOR v_column IN SELECT p.column_name FROM secrets.plain_columns p WHERE p.relation = p_relation AND p.bearer LOOP
        IF p_state ? v_column AND jsonb_typeof(p_state -> v_column) <> 'null' THEN
          p_state := jsonb_set(p_state, ARRAY[v_column], '{"$secret": true}'::jsonb);
        END IF;
      END LOOP;
      RETURN p_state;
    END
    $body$
  $sql$, '@schema@', quote_ident(current_schema()));

  EXECUTE replace($sql$
    CREATE OR REPLACE FUNCTION @schema@.activity_log_lines_keep_secrets_out() RETURNS trigger
      LANGUAGE plpgsql
      SET search_path = @schema@, pg_catalog, pg_temp
      AS $body$
    DECLARE
      v_relation text;
    BEGIN
      IF jsonb_typeof(NEW.after) = 'object' THEN v_relation := NEW.after ->> '$relation'; END IF;
      IF v_relation IS NULL AND jsonb_typeof(NEW.before) = 'object' THEN v_relation := NEW.before ->> '$relation'; END IF;
      IF jsonb_typeof(NEW.before) = 'object' THEN NEW.before := NEW.before - '$relation'; END IF;
      IF jsonb_typeof(NEW.after) = 'object' THEN NEW.after := NEW.after - '$relation'; END IF;
      IF v_relation IS NOT NULL THEN
        NEW.before := activity_relation_without_secrets(v_relation, NEW.before);
        NEW.after := activity_relation_without_secrets(v_relation, NEW.after);
      END IF;
      NEW.before := activity_without_secrets(NEW.record_kind, NEW.before);
      NEW.after := activity_without_secrets(NEW.record_kind, NEW.after);
      RETURN NEW;
    END
    $body$
  $sql$, '@schema@', quote_ident(current_schema()));

  EXECUTE format('REVOKE ALL ON FUNCTION %1$I.activity_relation_without_secrets(text, jsonb) FROM PUBLIC', current_schema());
  EXECUTE format('GRANT EXECUTE ON FUNCTION %1$I.activity_relation_without_secrets(text, jsonb) TO mados_app', current_schema());
END
$migration$;

CREATE FUNCTION activity_hide_relation_secrets(p_kind text, p_relation text) RETURNS bigint
  LANGUAGE sql
  AS $$
    WITH hidden AS (
      UPDATE activity_log_lines
         SET before = activity_relation_without_secrets(p_relation, before), after = activity_relation_without_secrets(p_relation, after)
       WHERE record_kind = p_kind RETURNING 1
    ) SELECT count(*) FROM hidden
  $$;
REVOKE ALL ON FUNCTION activity_hide_relation_secrets(text, text) FROM PUBLIC;
