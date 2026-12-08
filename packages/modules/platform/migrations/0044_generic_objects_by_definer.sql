-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION public.platform_object_writers(p_kind text) RETURNS text[]
  LANGUAGE sql IMMUTABLE
  SET search_path = pg_catalog, pg_temp
  AS $$
  SELECT coalesce((SELECT w.tools FROM (VALUES
    ('setting', ARRAY['settings.record-labels.set', 'retention.set', 'tracking.set', 'settings.general.set', 'notifications.defaults.set', 'send-limits.set']),
    ('custom-value', ARRAY['custom-values.create', 'custom-values.update', 'custom-values.delete']),
    ('developer-app', ARRAY['developer-apps.create', 'developer-apps.update', 'developer-apps.secret.rotate']),
    ('webhook-subscription', ARRAY['webhooks.subscriptions.create', 'webhooks.subscriptions.delete', 'apps.uninstall', 'webhooks.dispatch.settle']),
    ('webhook-delivery', ARRAY['webhooks.dispatch.settle']),
    ('data-export', ARRAY['data-exports.start']),
    ('activity-export', ARRAY['activity-log.export']),
    ('erasure-request', ARRAY['erasure-requests.create', 'erasure-requests.complete', 'erasure-requests.decline']),
    ('operator-access', ARRAY['operator-access.request']),
    ('own-provider', ARRAY['own-providers.connect', 'own-providers.check', 'own-providers.disconnect']),
    ('script', ARRAY['scripts.create', 'scripts.publish', 'scripts.rollback', 'scripts.switches.set']),
    ('script-source', ARRAY['scripts.create', 'scripts.publish']),
    ('scripts-all', ARRAY['scripts.switches.set']),
    ('sign-in', ARRAY['auth.mfa.require', 'auth.sso.connect', 'auth.sso.enforce']),
    ('notification-text', ARRAY['notifications.send', 'notifications.dispatch.settle']),
    ('import', ARRAY['imports.start', 'imports.run', 'imports.remove', 'imports.sources.start', 'imports.resume']),
    ('import-connection', ARRAY['imports.sources.connect', 'imports.sources.disconnect', 'imports.sources.start', 'imports.run']),
    ('relay-connection', ARRAY['relay-connection.start', 'relay-connection.finish', 'relay-connection.disconnect', 'relay-connection.switch']),
    ('relay-backup', ARRAY['relay-backups.start', 'relay-backups.delete']),
    ('relay-own-payments', ARRAY['relay-payments.open']),
    ('later-auth-device', ARRAY['auth.device.sign-in', 'auth.device.sign-out']),
    ('later-notifications-push', ARRAY['notifications.push.register']),
    ('later-branded-apps', ARRAY['branded-apps.configure', 'branded-apps.build'])
  ) AS w (kind, tools) WHERE w.kind = p_kind), ARRAY[]::text[])
$$;
REVOKE ALL ON FUNCTION public.platform_object_writers(text) FROM PUBLIC;

CREATE FUNCTION public.platform_object_put(p_id uuid, p_kind text, p_sub_account_id uuid, p_user_id uuid, p_data jsonb, p_deleted boolean, p_mode text)
  RETURNS SETOF public.platform_objects
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v public.platform_objects;
  v_found boolean;
  v_place uuid;
  v_xact xid8 := pg_current_xact_id_if_assigned();
BEGIN
  IF t.account_id IS NULL OR p_id IS NULL OR p_kind IS NULL OR p_mode NOT IN ('put', 'ensure', 'remove') THEN
    RAISE EXCEPTION 'a platform object is written inside a tenant transaction, by its id and kind' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_kind IN ('key', 'app', 'invitation', 'grant') THEN
    RAISE EXCEPTION 'a % is written by its own definer', p_kind USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (v_xact IS NULL OR NOT EXISTS (
    SELECT 1 FROM tenancy.call_claims c
     WHERE c.backend = pg_backend_pid() AND c.xact = v_xact AND c.place = tenancy.claim_place(t)
       AND c.tool = ANY (public.platform_object_writers(p_kind))
       AND permissions.caller_may_tool(c.tool)
  ))
  AND NOT (t.principal_kind = 'operator')
  AND NOT (t.principal_kind = 'import' AND p_kind IN ('import', 'import-connection'))
  AND NOT (t.principal_kind = 'app' AND p_kind = 'webhook-subscription' AND p_data ->> 'appId' = t.principal_id
           AND NOT EXISTS (SELECT 1 FROM public.platform_objects o WHERE o.account_id = t.account_id AND o.id = p_id AND o.data ->> 'appId' IS DISTINCT FROM t.principal_id))
  THEN
    RAISE EXCEPTION 'a platform object of kind % is written only by the tools that write it', p_kind USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT * INTO v FROM public.platform_objects o WHERE o.account_id = t.account_id AND o.id = p_id FOR UPDATE;
  v_found := FOUND;
  IF v_found AND v.kind <> p_kind THEN
    RAISE EXCEPTION 'object % is not a %', p_id, p_kind USING ERRCODE = 'insufficient_privilege';
  END IF;
  v_place := CASE WHEN v_found THEN v.sub_account_id ELSE p_sub_account_id END;
  IF (v_place = ANY (t.sub_account_ids) OR (v_place IS NULL AND t.sub_account_id IS NULL)) IS NOT TRUE THEN
    RAISE EXCEPTION 'this transaction does not reach the place of object %', p_id USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_mode = 'remove' THEN
    DELETE FROM public.platform_objects o WHERE o.account_id = t.account_id AND o.id = p_id;
    RETURN;
  END IF;
  IF p_mode = 'ensure' AND v_found THEN
    RETURN NEXT v;
    RETURN;
  END IF;
  IF p_data IS NULL OR jsonb_typeof(p_data) <> 'object' THEN
    RAISE EXCEPTION 'a platform object needs its data' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF v_found THEN
    RETURN QUERY
      UPDATE public.platform_objects o
         SET data = p_data, deleted_at = CASE WHEN coalesce(p_deleted, false) THEN coalesce(o.deleted_at, now()) END,
             version = o.version + 1, updated_at = now()
       WHERE o.account_id = t.account_id AND o.id = p_id
      RETURNING o.*;
  ELSE
    RETURN QUERY
      INSERT INTO public.platform_objects AS o (account_id, id, sub_account_id, kind, user_id, data, deleted_at)
      VALUES (t.account_id, p_id, p_sub_account_id, p_kind, p_user_id, p_data, CASE WHEN coalesce(p_deleted, p_mode = 'ensure') THEN now() END)
      RETURNING o.*;
  END IF;
END
$$;
REVOKE ALL ON FUNCTION public.platform_object_put(uuid, text, uuid, uuid, jsonb, boolean, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.platform_object_put(uuid, text, uuid, uuid, jsonb, boolean, text) TO mados_app;
