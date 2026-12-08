-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION custom_values_search_added() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  INSERT INTO public.search_values (sub_account_id, account_id, record_id, field, value)
    SELECT n.sub_account_id, n.account_id, n.record_id, 'field:' || n.field_id, lower(n.value_text) FROM added n
    WHERE n.index_type = 'text' AND n.value_text IS NOT NULL AND n.value_text <> '';
  RETURN NULL;
END
$$;

CREATE FUNCTION custom_values_search_removed() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  DELETE FROM public.search_values v USING removed o
    WHERE o.index_type = 'text' AND v.sub_account_id = o.sub_account_id AND v.record_id = o.record_id
      AND v.field = 'field:' || o.field_id AND v.value = lower(o.value_text);
  RETURN NULL;
END
$$;

REVOKE ALL ON FUNCTION custom_values_search_added() FROM PUBLIC;
REVOKE ALL ON FUNCTION custom_values_search_removed() FROM PUBLIC;
CREATE TRIGGER custom_values_search_added AFTER INSERT ON custom_field_index REFERENCING NEW TABLE AS added
  FOR EACH STATEMENT EXECUTE FUNCTION custom_values_search_added();
CREATE TRIGGER custom_values_search_removed AFTER DELETE ON custom_field_index REFERENCING OLD TABLE AS removed
  FOR EACH STATEMENT EXECUTE FUNCTION custom_values_search_removed();
ALTER TABLE custom_field_index ENABLE ALWAYS TRIGGER custom_values_search_added;
ALTER TABLE custom_field_index ENABLE ALWAYS TRIGGER custom_values_search_removed;

CREATE INDEX search_values_custom ON search_values USING gin (value gin_trgm_ops) WHERE field >= 'field:' AND field < 'field;';

INSERT INTO search_values (sub_account_id, account_id, record_id, field, value)
  SELECT sub_account_id, account_id, record_id, 'field:' || field_id, lower(value_text) FROM custom_field_index
  WHERE index_type = 'text' AND value_text IS NOT NULL AND value_text <> '';

CREATE OR REPLACE FUNCTION search_contains(p_sub_account_id uuid, p_field text, p_text text, p_viewer uuid, p_hidden text[], p_limit integer)
  RETURNS SETOF uuid
  LANGUAGE plpgsql STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_key text;
BEGIN
  IF p_sub_account_id IS NULL OR p_field IS NULL OR coalesce(p_text, '') = ''
     OR NOT p_sub_account_id = ANY (coalesce(tenancy.sub_account_ids(), '{}'::uuid[])) THEN
    RETURN;
  END IF;
  IF p_field ~ '^field:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    SELECT d.key INTO v_key FROM public.field_definitions d
      WHERE d.sub_account_id = p_sub_account_id AND d.account_id = tenancy.account_id() AND d.id = substr(p_field, 7)::uuid AND d.deleted_at IS NULL;
  ELSE
    v_key := split_part(p_field, ':', 2);
  END IF;
  IF v_key IS NULL OR v_key = ANY (coalesce(p_hidden, '{}'::text[])) THEN
    RETURN;
  END IF;
  RETURN QUERY EXECUTE format(
    'SELECT v.record_id FROM public.search_values v
     WHERE v.sub_account_id = $1 AND v.account_id = $2 AND v.field = %L AND v.value LIKE $3
       AND ($4::uuid IS NULL
            OR EXISTS (SELECT 1 FROM public.record_state s
                       WHERE s.sub_account_id = $1 AND s.account_id = $2 AND s.record_id = v.record_id AND s.owner_id = $4)
            OR EXISTS (SELECT 1 FROM public.record_followers f
                       WHERE f.sub_account_id = $1 AND f.account_id = $2 AND f.record_id = v.record_id AND f.user_id = $4))
     LIMIT $5', p_field)
    USING p_sub_account_id, tenancy.account_id(),
      '%' || replace(replace(replace(lower(p_text), '\', '\\'), '%', '\%'), '_', '\_') || '%',
      p_viewer, p_limit;
END
$$;
