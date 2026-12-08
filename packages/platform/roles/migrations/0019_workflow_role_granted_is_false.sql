-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE OR REPLACE FUNCTION permissions.workflow_role(OUT built_in text, OUT role_id uuid, OUT granted boolean, OUT tools text[]) RETURNS SETOF record
  LANGUAGE plpgsql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_workflow text;
  v_step text;
  v record;
BEGIN
  IF t.account_id IS NULL OR t.sub_account_id IS NULL OR t.principal_kind IS NULL OR t.principal_kind NOT IN ('workflow', 'workflow-ai-step') THEN
    RETURN;
  END IF;
  v_workflow := CASE t.principal_kind WHEN 'workflow' THEN t.principal_id ELSE split_part(t.principal_id, '/', 1) END;
  IF v_workflow IS NULL OR v_workflow !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RETURN;
  END IF;
  SELECT w.publisher_role, w.definition, w.grant_revoked_at INTO v FROM engine.workflow_version w
   WHERE w.account_id = t.account_id AND w.workflow_id = v_workflow::uuid
     AND (w.sub_account_id IS NULL OR w.sub_account_id = t.sub_account_id)
   ORDER BY w.version DESC LIMIT 1;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  built_in := CASE WHEN v.publisher_role ->> 'builtIn' IN ('owner', 'admin', 'user') THEN v.publisher_role ->> 'builtIn' END;
  role_id := CASE WHEN v.publisher_role ->> 'roleId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN (v.publisher_role ->> 'roleId')::uuid END;
  granted := coalesce(jsonb_typeof(v.publisher_role -> 'grant') = 'object', false);
  IF t.principal_kind = 'workflow-ai-step' THEN
    v_step := split_part(t.principal_id, '/', 2);
    SELECT CASE WHEN e.s -> 'agent' -> 'tools' = to_jsonb('all'::text) THEN NULL
                ELSE ARRAY(SELECT jsonb_array_elements_text(CASE WHEN jsonb_typeof(e.s -> 'agent' -> 'tools') = 'array' THEN e.s -> 'agent' -> 'tools' ELSE '[]'::jsonb END)) END
      INTO tools
      FROM jsonb_array_elements(v.definition -> 'steps') WITH ORDINALITY AS e(s, ord)
     WHERE coalesce(e.s ->> 'id', (e.ord - 1)::text) = v_step AND e.s ->> 'kind' = 'tool' AND jsonb_typeof(e.s -> 'agent') = 'object'
     LIMIT 1;
    IF NOT FOUND THEN
      RETURN;
    END IF;
  ELSIF granted THEN
    IF v.grant_revoked_at IS NOT NULL THEN
      RETURN;
    END IF;
    tools := CASE WHEN v.publisher_role -> 'grant' -> 'tools' = to_jsonb('all'::text) THEN NULL
                  ELSE ARRAY(SELECT jsonb_array_elements_text(CASE WHEN jsonb_typeof(v.publisher_role -> 'grant' -> 'tools') = 'array' THEN v.publisher_role -> 'grant' -> 'tools' ELSE '[]'::jsonb END)) END;
  END IF;
  RETURN NEXT;
END
$$;
REVOKE ALL ON FUNCTION permissions.workflow_role() FROM PUBLIC;
