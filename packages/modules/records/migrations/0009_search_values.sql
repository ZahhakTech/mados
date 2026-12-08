-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE TABLE search_values (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  record_id uuid NOT NULL,
  field text NOT NULL,
  value text COLLATE "C" NOT NULL
);
ALTER TABLE search_values ENABLE ROW LEVEL SECURITY;
ALTER TABLE search_values FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON search_values TO mados_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON search_values FROM PUBLIC;
CREATE INDEX search_values_by_record ON search_values (sub_account_id, record_id);
INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.search_values', 'moves', 'The text values of the Sub-account''s Records go with them.');

CREATE FUNCTION search_contains(p_sub_account_id uuid, p_field text, p_text text, p_viewer uuid, p_hidden text[], p_limit integer)
  RETURNS SETOF uuid
  LANGUAGE plpgsql STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF p_sub_account_id IS NULL OR p_field IS NULL OR coalesce(p_text, '') = ''
     OR NOT p_sub_account_id = ANY (coalesce(tenancy.sub_account_ids(), '{}'::uuid[]))
     OR split_part(p_field, ':', 2) = ANY (coalesce(p_hidden, '{}'::text[])) THEN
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
REVOKE ALL ON FUNCTION search_contains(uuid, text, text, uuid, text[], integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION search_contains(uuid, text, text, uuid, text[], integer) TO mados_app;
