-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE OR REPLACE FUNCTION public.workflows_app_steps_put(p_triggers jsonb, p_actions jsonb, p_signing_secret_id uuid) RETURNS bigint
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
  IF NOT permissions.caller_may('workflows', 'edit') THEN
    RAISE EXCEPTION 'only an App whose scopes may edit workflows registers workflow steps' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF jsonb_typeof(p_triggers) IS DISTINCT FROM 'array' OR jsonb_typeof(p_actions) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'triggers and actions are lists' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_signing_secret_id IS NOT NULL AND NOT (
    EXISTS (SELECT 1 FROM secrets.secrets s
             WHERE s.account_id = t.account_id AND s.sub_account_id = t.sub_account_id AND s.id = p_signing_secret_id
               AND s.purpose = 'workflows.app-action-signing' AND s.created_at = now())
    AND NOT EXISTS (SELECT 1 FROM public.workflow_app_steps w
                     WHERE w.sub_account_id = t.sub_account_id AND w.account_id = t.account_id
                       AND w.signing_secret_id = p_signing_secret_id AND w.app_id <> t.principal_id)
  ) THEN
    RAISE EXCEPTION 'an App''s steps are signed with a secret its own registration made' USING ERRCODE = 'insufficient_privilege';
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
