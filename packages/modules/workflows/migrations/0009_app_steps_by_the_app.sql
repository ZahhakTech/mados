-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON workflow_app_steps FROM mados_app;
GRANT UPDATE (version) ON workflow_app_steps TO mados_app;

CREATE FUNCTION public.workflows_app_steps_put(p_triggers jsonb, p_actions jsonb, p_signing_secret_id uuid) RETURNS bigint
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_version bigint;
BEGIN
  IF t.account_id IS NULL OR t.sub_account_id IS NULL OR t.principal_kind IS DISTINCT FROM 'app' THEN
    RAISE EXCEPTION 'only an App registers its own workflow steps, in a Sub-account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF jsonb_typeof(p_triggers) IS DISTINCT FROM 'array' OR jsonb_typeof(p_actions) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'triggers and actions are lists' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  INSERT INTO public.workflow_app_steps AS s (sub_account_id, account_id, app_id, triggers, actions, signing_secret_id)
    VALUES (t.sub_account_id, t.account_id, t.principal_id, p_triggers, p_actions, p_signing_secret_id)
    ON CONFLICT (sub_account_id, account_id, app_id) DO UPDATE
      SET triggers = excluded.triggers, actions = excluded.actions, version = s.version + 1,
          signing_secret_id = coalesce(s.signing_secret_id, excluded.signing_secret_id)
    RETURNING s.version INTO v_version;
  RETURN v_version;
END
$$;
REVOKE ALL ON FUNCTION public.workflows_app_steps_put(jsonb, jsonb, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.workflows_app_steps_put(jsonb, jsonb, uuid) TO mados_app;

CREATE FUNCTION public.workflows_app_steps_restore(p_app_id text, p_triggers jsonb, p_actions jsonb) RETURNS bigint
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_actions jsonb;
  v_version bigint;
BEGIN
  IF t.account_id IS NULL OR t.sub_account_id IS NULL THEN
    RAISE EXCEPTION 'an App''s workflow steps are put back in their Sub-account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT s.actions INTO v_actions FROM public.workflow_app_steps s
   WHERE s.sub_account_id = t.sub_account_id AND s.account_id = t.account_id AND s.app_id = p_app_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  IF NOT ((t.principal_kind = 'app' AND t.principal_id = p_app_id)
          OR (permissions.caller_may('workflows', 'edit') AND NOT EXISTS (
                SELECT 1 FROM jsonb_array_elements(coalesce(p_actions, '[]')) a WHERE NOT (v_actions @> jsonb_build_array(a))))) THEN
    RAISE EXCEPTION 'only the App points its actions anywhere; an undo by a User only takes them away' USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE public.workflow_app_steps s SET triggers = coalesce(p_triggers, '[]'), actions = coalesce(p_actions, '[]'), version = s.version + 1
   WHERE s.sub_account_id = t.sub_account_id AND s.account_id = t.account_id AND s.app_id = p_app_id
  RETURNING s.version INTO v_version;
  RETURN v_version;
END
$$;
REVOKE ALL ON FUNCTION public.workflows_app_steps_restore(text, jsonb, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.workflows_app_steps_restore(text, jsonb, jsonb) TO mados_app;
