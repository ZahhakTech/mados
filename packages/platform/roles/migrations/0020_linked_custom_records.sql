-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION permissions.linked_custom_records(p_ids uuid[], p_named uuid[]) RETURNS SETOF uuid
  LANGUAGE plpgsql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_sub uuid := tenancy.sub_account_id();
  v_account uuid := tenancy.account_id();
BEGIN
  IF p_ids IS NULL OR p_named IS NULL OR cardinality(p_ids) = 0 OR cardinality(p_named) = 0 OR v_sub IS NULL THEN
    RETURN;
  END IF;
  RETURN QUERY
    SELECT r.id FROM public.records r
     WHERE r.sub_account_id = v_sub AND r.account_id = v_account AND r.id = ANY (p_ids) AND r.kind LIKE 'custom:%'
       AND EXISTS (SELECT 1 FROM public.record_links l
                    WHERE l.sub_account_id = r.sub_account_id AND l.account_id = r.account_id AND l.deleted_at IS NULL
                      AND ((l.from_id = r.id AND l.to_id = ANY (p_named)) OR (l.to_id = r.id AND l.from_id = ANY (p_named))));
END
$$;
REVOKE ALL ON FUNCTION permissions.linked_custom_records(uuid[], uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION permissions.linked_custom_records(uuid[], uuid[]) TO mados_app;
