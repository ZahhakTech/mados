-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION public.account_plan_seats(p_account uuid, p_sub_account uuid)
  RETURNS TABLE (seats integer, users integer, waiting integer)
  LANGUAGE plpgsql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  RETURN QUERY
    SELECT (SELECT CASE WHEN s.status = 'awaiting-payment' OR p.per_seat THEN NULL ELSE s.seats END
              FROM public.plan_subscriptions s
              JOIN public.client_plans p ON p.account_id = s.account_id AND p.id = s.client_plan_id
             WHERE s.account_id = p_account AND s.sub_account_id = p_sub_account AND s.status <> 'ended'
             ORDER BY s.created_at DESC LIMIT 1),
           (SELECT pg_catalog.count(DISTINCT u.id)::integer FROM public.users u
             WHERE u.account_id = p_account AND u.deactivated_at IS NULL
               AND EXISTS (SELECT 1 FROM public.user_reach r WHERE r.account_id = u.account_id AND r.user_id = u.id AND r.sub_account_id = p_sub_account)
               AND NOT EXISTS (SELECT 1 FROM public.account_user_roles a WHERE a.account_id = u.account_id AND a.user_id = u.id AND a.built_in IN ('owner', 'admin'))),
           (SELECT pg_catalog.count(*)::integer FROM public.platform_objects o
             WHERE o.account_id = p_account AND o.sub_account_id = p_sub_account AND o.kind = 'invitation' AND o.deleted_at IS NULL
               AND o.data ->> 'status' = 'waiting' AND (o.data ->> 'expiresAt')::timestamptz > pg_catalog.now());
END
$$;
REVOKE ALL ON FUNCTION public.account_plan_seats(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.account_plan_seats(uuid, uuid) TO mados_app;
