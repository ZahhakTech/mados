-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE activity_log_lines ADD COLUMN relation text;

CREATE FUNCTION activity_camel_key(p_column text) RETURNS text
  LANGUAGE sql IMMUTABLE
  AS $$
    SELECT string_agg(CASE WHEN t.o = 1 THEN t.w ELSE upper(left(t.w, 1)) || substr(t.w, 2) END, '' ORDER BY t.o)
      FROM unnest(string_to_array(p_column, '_')) WITH ORDINALITY AS t(w, o)
  $$;
REVOKE ALL ON FUNCTION activity_camel_key(text) FROM PUBLIC;

DO $migration$
BEGIN
  EXECUTE replace($sql$
    CREATE FUNCTION @schema@.activity_bearer_keys(p_relation text) RETURNS text[]
      LANGUAGE sql STABLE
      SECURITY DEFINER
      SET search_path = @schema@, pg_catalog, pg_temp
      AS $body$
        SELECT array_agg(DISTINCT k.key) FROM secrets.plain_columns p
          CROSS JOIN LATERAL (VALUES (p.column_name), (activity_camel_key(p.column_name))) AS k(key)
         WHERE p.relation = p_relation AND p.bearer
      $body$
  $sql$, '@schema@', quote_ident(current_schema()));

  EXECUTE replace($sql$
    CREATE FUNCTION @schema@.activity_masked(p_state jsonb, p_keys text[]) RETURNS jsonb
      LANGUAGE plpgsql IMMUTABLE
      SET search_path = @schema@, pg_catalog, pg_temp
      AS $body$
    DECLARE
      v_key text;
    BEGIN
      IF p_keys IS NULL OR p_state IS NULL OR jsonb_typeof(p_state) <> 'object' THEN
        RETURN p_state;
      END IF;
      FOREACH v_key IN ARRAY p_keys LOOP
        IF p_state ? v_key AND jsonb_typeof(p_state -> v_key) <> 'null' THEN
          p_state := jsonb_set(p_state, ARRAY[v_key], '{"$secret": true}'::jsonb);
        END IF;
      END LOOP;
      RETURN p_state;
    END
    $body$
  $sql$, '@schema@', quote_ident(current_schema()));

  EXECUTE replace($sql$
    CREATE OR REPLACE FUNCTION @schema@.activity_relation_without_secrets(p_relation text, p_state jsonb) RETURNS jsonb
      LANGUAGE sql STABLE
      SECURITY DEFINER
      SET search_path = @schema@, pg_catalog, pg_temp
      AS $body$
        SELECT CASE WHEN p_relation IS NULL THEN p_state ELSE activity_masked(p_state, activity_bearer_keys(p_relation)) END
      $body$
  $sql$, '@schema@', quote_ident(current_schema()));

  EXECUTE replace($sql$
    CREATE OR REPLACE FUNCTION @schema@.activity_log_lines_keep_secrets_out() RETURNS trigger
      LANGUAGE plpgsql
      SET search_path = @schema@, pg_catalog, pg_temp
      AS $body$
    DECLARE
      v_relation text;
      v_keys text[];
    BEGIN
      IF jsonb_typeof(NEW.after) = 'object' THEN v_relation := NEW.after ->> '$relation'; END IF;
      IF v_relation IS NULL AND jsonb_typeof(NEW.before) = 'object' THEN v_relation := NEW.before ->> '$relation'; END IF;
      IF jsonb_typeof(NEW.before) = 'object' THEN NEW.before := NEW.before - '$relation'; END IF;
      IF jsonb_typeof(NEW.after) = 'object' THEN NEW.after := NEW.after - '$relation'; END IF;
      IF v_relation IS NOT NULL THEN NEW.relation := v_relation; END IF;
      IF NEW.relation IS NOT NULL THEN
        v_keys := activity_bearer_keys(NEW.relation);
        IF v_keys IS NOT NULL THEN
          NEW.before := activity_masked(NEW.before, v_keys);
          NEW.after := activity_masked(NEW.after, v_keys);
        END IF;
      END IF;
      NEW.before := activity_without_secrets(NEW.record_kind, NEW.before);
      NEW.after := activity_without_secrets(NEW.record_kind, NEW.after);
      RETURN NEW;
    END
    $body$
  $sql$, '@schema@', quote_ident(current_schema()));

  EXECUTE format('REVOKE ALL ON FUNCTION %1$I.activity_bearer_keys(text) FROM PUBLIC', current_schema());
  EXECUTE format('GRANT EXECUTE ON FUNCTION %1$I.activity_bearer_keys(text) TO mados_app', current_schema());
  EXECUTE format('REVOKE ALL ON FUNCTION %1$I.activity_masked(jsonb, text[]) FROM PUBLIC', current_schema());
  EXECUTE format('GRANT EXECUTE ON FUNCTION %1$I.activity_masked(jsonb, text[]) TO mados_app', current_schema());
END
$migration$;

CREATE OR REPLACE FUNCTION activity_hide_relation_secrets(p_kind text, p_relation text) RETURNS bigint
  LANGUAGE sql
  AS $$
    WITH hidden AS (
      UPDATE activity_log_lines SET relation = p_relation, before = before, after = after WHERE record_kind = p_kind RETURNING 1
    ) SELECT count(*) FROM hidden
  $$;
REVOKE ALL ON FUNCTION activity_hide_relation_secrets(text, text) FROM PUBLIC;
