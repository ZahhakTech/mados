-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION engine.move_enrollments(p_ids uuid[], p_step text) RETURNS SETOF uuid
  LANGUAGE sql
  SECURITY DEFINER
  SET search_path = engine, pg_catalog, pg_temp
  AS $$
  UPDATE engine.pending p
     SET step = s.idx,
         state = CASE WHEN p.state = 3 THEN 3 ELSE 0 END,
         held_from = CASE WHEN p.state = 3 THEN 0 ELSE NULL END,
         run_at = now(), attempts = 0, last_error = NULL, fence = p.fence + 1,
         lease_until = '-infinity', lease_owner = NULL
    FROM engine.workflow_version v
    CROSS JOIN LATERAL (
      SELECT (e.ord - 1)::smallint AS idx
        FROM jsonb_array_elements(v.definition -> 'steps') WITH ORDINALITY AS e(s, ord)
       WHERE e.s ->> 'id' = p_step
       LIMIT 1
    ) s
   WHERE p.account_id = tenancy.account_id() AND p.sub_account_id = ANY (tenancy.sub_account_ids())
     AND p.enrollment_id = ANY (p_ids) AND p.send_state = 0
     AND v.account_id = p.account_id AND v.id = p.workflow_version_id
  RETURNING p.enrollment_id
$$;

GRANT EXECUTE ON FUNCTION engine.move_enrollments(uuid[], text) TO mados_app;
