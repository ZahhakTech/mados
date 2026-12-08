-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE OR REPLACE FUNCTION public.platform_object_writers(p_kind text) RETURNS text[]
  LANGUAGE sql IMMUTABLE
  SET search_path = pg_catalog, pg_temp
  AS $$
  SELECT coalesce((SELECT w.tools FROM (VALUES
    ('setting', ARRAY['settings.record-labels.set', 'retention.set', 'tracking.set', 'settings.general.set', 'notifications.defaults.set', 'send-limits.set', 'settings.business-hours.set']),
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
    ('later-branded-apps', ARRAY['branded-apps.configure', 'branded-apps.build']),
    ('menu-layout', ARRAY['menu.layouts.create', 'menu.layouts.update', 'menu.layouts.delete', 'menu.layouts.assign']),
    ('menu-assignments', ARRAY['menu.layouts.assign']),
    ('announcement', ARRAY['announcements.create', 'announcements.update', 'announcements.publish', 'announcements.unpublish', 'announcements.delete'])
  ) AS w (kind, tools) WHERE w.kind = p_kind), ARRAY[]::text[])
$$;

CREATE OR REPLACE FUNCTION public.platform_user_object_put(p_id uuid, p_kind text, p_user_id uuid, p_data jsonb, p_deleted boolean, p_remove boolean)
  RETURNS SETOF public.platform_objects
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v public.platform_objects;
  v_found boolean;
  v_user uuid := permissions.caller_user();
BEGIN
  IF t.account_id IS NULL OR p_id IS NULL OR p_user_id IS NULL OR p_kind IS NULL
     OR p_kind NOT IN ('preferences', 'user-profile', 'notification-choices', 'sign-in', 'menu-pins', 'announcement-dismissals') THEN
    RAISE EXCEPTION 'a User''s own object is written inside a tenant transaction, by its id, kind and User' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF v_user IS DISTINCT FROM p_user_id AND (p_kind <> 'user-profile' OR NOT permissions.caller_may('users', 'manage-settings')) THEN
    RAISE EXCEPTION 'only the User changes their own %', p_kind USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF t.sub_account_id IS NOT NULL AND v_user IS DISTINCT FROM p_user_id THEN
    IF NOT EXISTS (
         SELECT 1 FROM public.users u
          WHERE u.account_id = t.account_id AND u.id = p_user_id
            AND (u.reach = 'all' OR EXISTS (SELECT 1 FROM public.user_reach r WHERE r.account_id = u.account_id AND r.user_id = u.id AND r.sub_account_id = t.sub_account_id))) THEN
      RAISE EXCEPTION 'only a User who works here has a profile changed from here' USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;
  SELECT * INTO v FROM public.platform_objects o WHERE o.account_id = t.account_id AND o.id = p_id FOR UPDATE;
  v_found := FOUND;
  IF v_found AND (v.kind <> p_kind OR v.sub_account_id IS NOT NULL OR v.user_id IS DISTINCT FROM p_user_id) THEN
    RAISE EXCEPTION 'object % is not the % of User %', p_id, p_kind, p_user_id USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF coalesce(p_remove, false) THEN
    DELETE FROM public.platform_objects o WHERE o.account_id = t.account_id AND o.id = p_id;
    RETURN;
  END IF;
  IF p_data IS NULL OR jsonb_typeof(p_data) <> 'object' THEN
    RAISE EXCEPTION 'a User''s own object needs its data' USING ERRCODE = 'invalid_parameter_value';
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
      VALUES (t.account_id, p_id, NULL, p_kind, p_user_id, p_data, CASE WHEN coalesce(p_deleted, false) THEN now() END)
      RETURNING o.*;
  END IF;
END
$$;
