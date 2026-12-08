-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

SELECT tenancy.account_rows_policies('public.report_templates', 'account_id = tenancy.account_id()', false);

CREATE FUNCTION public.reporting_template_put(p_id uuid, p_state jsonb) RETURNS public.report_templates
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_user uuid := permissions.caller_user();
  v public.report_templates;
  v_deleted boolean := jsonb_typeof(p_state -> 'deletedAt') = 'string';
BEGIN
  IF t.account_id IS NULL OR p_id IS NULL OR jsonb_typeof(p_state) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'a dashboard template is written inside a tenant transaction, by its id and state' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT permissions.caller_may('reporting', 'create') THEN
    RAISE EXCEPTION 'only a caller whose Role may create in Reporting saves a dashboard template' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT * INTO v FROM public.report_templates r WHERE r.account_id = t.account_id AND r.id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    INSERT INTO public.report_templates (account_id, id, name, widgets, custom_metrics, created_by, deleted_at)
      VALUES (t.account_id, p_id, p_state ->> 'name', coalesce(p_state -> 'widgets', '[]'::jsonb), coalesce(p_state -> 'customMetrics', '[]'::jsonb), v_user,
              CASE WHEN v_deleted THEN now() END)
      RETURNING * INTO v;
    RETURN v;
  END IF;
  IF t.sub_account_id IS NOT NULL AND (v_user IS NULL OR v.created_by IS DISTINCT FROM v_user) THEN
    RAISE EXCEPTION 'only its maker changes the Account''s dashboard template from a Sub-account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE public.report_templates r
     SET name = p_state ->> 'name', widgets = coalesce(p_state -> 'widgets', '[]'::jsonb), custom_metrics = coalesce(p_state -> 'customMetrics', '[]'::jsonb),
         deleted_at = CASE WHEN v_deleted THEN coalesce(r.deleted_at, now()) END, version = r.version + 1
   WHERE r.account_id = t.account_id AND r.id = p_id
   RETURNING * INTO v;
  RETURN v;
END
$$;
REVOKE ALL ON FUNCTION public.reporting_template_put(uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.reporting_template_put(uuid, jsonb) TO mados_app;
