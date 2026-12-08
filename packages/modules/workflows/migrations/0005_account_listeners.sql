-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION workflows_account_listeners(p_kinds text[])
  RETURNS TABLE (id uuid, live_version integer, type text, definition jsonb)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = public, pg_catalog, pg_temp
  AS $$
  SELECT w.id, w.live_version, w.type, v.definition
    FROM workflows w
    JOIN workflow_versions v ON v.account_id = w.account_id AND v.workflow_id = w.id AND v.number = w.live_version
   WHERE tenancy.sub_account_id() IS NOT NULL
     AND w.account_id = tenancy.account_id() AND w.sub_account_id IS NULL
     AND w.status = 'published' AND w.deleted_at IS NULL
     AND EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(v.definition -> 'triggers', '[]'::jsonb)) t WHERE t ->> 'kind' = ANY (p_kinds))
     AND EXISTS (SELECT 1 FROM engine.workflow_version ev
                  WHERE ev.account_id = w.account_id AND ev.workflow_id = w.id AND ev.retired_at IS NULL AND ev.sub_account_id IS NULL
                    AND engine.publisher_reaches(ev.account_id, ev.publisher_user_id, tenancy.sub_account_id()))
   ORDER BY w.created_at, w.id
$$;
REVOKE ALL ON FUNCTION workflows_account_listeners(text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workflows_account_listeners(text[]) TO mados_app;
