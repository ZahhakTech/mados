-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE activity_secret_fields (
  record_kind text NOT NULL CHECK (record_kind ~ '^[a-z][a-z0-9-]*$'),
  field text NOT NULL CHECK (btrim(field) <> ''),
  why text NOT NULL CHECK (btrim(why) <> ''),
  PRIMARY KEY (record_kind, field)
);
ALTER TABLE activity_secret_fields ENABLE ROW LEVEL SECURITY;
ALTER TABLE activity_secret_fields FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON activity_secret_fields TO mados_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON activity_secret_fields FROM PUBLIC;

DO $migration$
BEGIN
  EXECUTE replace($sql$
    CREATE FUNCTION @schema@.activity_without_secrets(p_kind text, p_state jsonb) RETURNS jsonb
      LANGUAGE plpgsql STABLE
      SECURITY DEFINER
      SET search_path = @schema@, pg_catalog, pg_temp
      AS $body$
    DECLARE
      v_field text;
    BEGIN
      IF p_state IS NULL OR jsonb_typeof(p_state) <> 'object' THEN
        RETURN p_state;
      END IF;
      FOR v_field IN SELECT s.field FROM activity_secret_fields s WHERE s.record_kind = p_kind LOOP
        IF p_state ? v_field AND jsonb_typeof(p_state -> v_field) <> 'null' THEN
          p_state := jsonb_set(p_state, ARRAY[v_field], '{"$secret": true}'::jsonb);
        END IF;
      END LOOP;
      RETURN p_state;
    END
    $body$
  $sql$, '@schema@', quote_ident(current_schema()));

  EXECUTE replace($sql$
    CREATE FUNCTION @schema@.activity_log_lines_keep_secrets_out() RETURNS trigger
      LANGUAGE plpgsql
      SET search_path = @schema@, pg_catalog, pg_temp
      AS $body$
    BEGIN
      NEW.before := activity_without_secrets(NEW.record_kind, NEW.before);
      NEW.after := activity_without_secrets(NEW.record_kind, NEW.after);
      RETURN NEW;
    END
    $body$
  $sql$, '@schema@', quote_ident(current_schema()));

  EXECUTE format('REVOKE ALL ON FUNCTION %1$I.activity_without_secrets(text, jsonb) FROM PUBLIC', current_schema());
  EXECUTE format('GRANT EXECUTE ON FUNCTION %1$I.activity_without_secrets(text, jsonb) TO mados_app', current_schema());
END
$migration$;

CREATE TRIGGER activity_log_lines_keep_secrets_out
  BEFORE INSERT OR UPDATE OF before, after, record_kind ON activity_log_lines
  FOR EACH ROW EXECUTE FUNCTION activity_log_lines_keep_secrets_out();

CREATE FUNCTION activity_hide_secret_fields(p_kind text) RETURNS bigint
  LANGUAGE sql
  AS $$
    WITH hidden AS (
      UPDATE activity_log_lines SET before = before, after = after WHERE record_kind = p_kind RETURNING 1
    ) SELECT count(*) FROM hidden
  $$;
REVOKE ALL ON FUNCTION activity_hide_secret_fields(text) FROM PUBLIC;
