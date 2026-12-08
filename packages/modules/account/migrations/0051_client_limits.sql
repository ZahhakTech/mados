-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE public.client_settings
  ADD COLUMN users_limit integer CHECK (users_limit IS NULL OR users_limit >= 1),
  ADD COLUMN contacts_limit integer CHECK (contacts_limit IS NULL OR contacts_limit >= 1);

CREATE FUNCTION public.account_set_client_limits(p_sub_account_id uuid, p_users integer, p_contacts integer) RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_users integer;
  v_contacts integer;
BEGIN
  IF t.account_id IS NULL OR p_sub_account_id IS NULL THEN
    RAISE EXCEPTION 'a Sub-account''s limits are set inside a tenant transaction' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.sub_accounts s WHERE s.account_id = t.account_id AND s.id = p_sub_account_id AND s.id = ANY (t.sub_account_ids)) THEN
    RAISE EXCEPTION 'Sub-account % is not in this transaction''s reach', p_sub_account_id USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT c.users_limit, c.contacts_limit INTO v_users, v_contacts FROM public.client_settings c
   WHERE c.sub_account_id = p_sub_account_id AND c.account_id = t.account_id FOR UPDATE;
  IF v_users IS NOT DISTINCT FROM p_users AND v_contacts IS NOT DISTINCT FROM p_contacts THEN
    RETURN;
  END IF;
  IF t.sub_account_id IS NOT NULL THEN
    RAISE EXCEPTION 'only the Account sets a Sub-account''s limits' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT permissions.caller_may_tool('clients.limits.set') THEN
    RAISE EXCEPTION 'only a caller who may set Sub-accounts'' limits sets them' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (p_users IS NOT NULL AND p_users < 1) OR (p_contacts IS NOT NULL AND p_contacts < 1) THEN
    RAISE EXCEPTION 'a limit is at least 1, or none' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  UPDATE public.client_settings SET users_limit = p_users, contacts_limit = p_contacts
   WHERE sub_account_id = p_sub_account_id AND account_id = t.account_id;
END
$$;
REVOKE ALL ON FUNCTION public.account_set_client_limits(uuid, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.account_set_client_limits(uuid, integer, integer) TO mados_app;

CREATE OR REPLACE FUNCTION public.account_plan_seats(p_account uuid, p_sub_account uuid)
  RETURNS TABLE (seats integer, users integer, waiting integer)
  LANGUAGE plpgsql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  RETURN QUERY
    SELECT coalesce(
             (SELECT c.users_limit FROM public.client_settings c WHERE c.account_id = p_account AND c.sub_account_id = p_sub_account),
             (SELECT CASE WHEN s.status = 'awaiting-payment' OR p.per_seat THEN NULL ELSE s.seats END
                FROM public.plan_subscriptions s
                JOIN public.client_plans p ON p.account_id = s.account_id AND p.id = s.client_plan_id
               WHERE s.account_id = p_account AND s.sub_account_id = p_sub_account AND s.status <> 'ended'
               ORDER BY s.created_at DESC LIMIT 1)),
           (SELECT pg_catalog.count(DISTINCT u.id)::integer FROM public.users u
             WHERE u.account_id = p_account AND u.deactivated_at IS NULL
               AND EXISTS (SELECT 1 FROM public.user_reach r WHERE r.account_id = u.account_id AND r.user_id = u.id AND r.sub_account_id = p_sub_account)
               AND NOT EXISTS (SELECT 1 FROM public.account_user_roles a WHERE a.account_id = u.account_id AND a.user_id = u.id AND a.built_in IN ('owner', 'admin'))),
           (SELECT pg_catalog.count(*)::integer FROM public.platform_objects o
             WHERE o.account_id = p_account AND o.sub_account_id = p_sub_account AND o.kind = 'invitation' AND o.deleted_at IS NULL
               AND o.data ->> 'status' = 'waiting' AND (o.data ->> 'expiresAt')::timestamptz > pg_catalog.now());
END
$$;
