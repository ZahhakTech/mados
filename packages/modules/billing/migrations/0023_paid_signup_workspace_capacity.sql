-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION billing.reserved_workspaces(p_account uuid) RETURNS integer
  LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF to_regprocedure('public.account_reserved_signup_count(uuid)') IS NULL THEN RETURN 0; END IF;
  RETURN public.account_reserved_signup_count(p_account);
END
$$;
REVOKE ALL ON FUNCTION billing.reserved_workspaces(uuid) FROM PUBLIC;

CREATE FUNCTION billing.reserved_workspaces_here() RETURNS integer
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RETURN CASE WHEN tenancy.account_id() IS NOT NULL AND tenancy.sub_account_id() IS NULL AND
      (permissions.caller_may_tool('clients.create') OR permissions.caller_may_tool('clients.resume') OR
       permissions.caller_may_tool('handovers.accept') OR permissions.caller_may_tool('billing.subscription.start') OR
       permissions.caller_may_tool('billing.plan.change') OR permissions.caller_may_tool('activity-log.undo'))
      THEN billing.reserved_workspaces(tenancy.account_id()) ELSE 0 END;
END
$$;
REVOKE ALL ON FUNCTION billing.reserved_workspaces_here() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION billing.reserved_workspaces_here() TO mados_app;

CREATE FUNCTION billing.workspace_room_refusal(p_account_id uuid, p_new_admission boolean) RETURNS text
  LANGUAGE sql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT coalesce(
      (SELECT CASE WHEN n.open >= p.sub_account_limit THEN
                format('The %s Plan allows %s Sub-accounts open and not paused, and there are %s already. Pause or delete one first, or change the Plan.', p.name, p.sub_account_limit, n.open)
              ELSE format('The %s Plan has no available workspace because of paid sign-ups awaiting setup.', p.name) END
         FROM billing.accounts r
         JOIN billing.plans p ON p.id = r.plan_id
         CROSS JOIN LATERAL (SELECT count(*)::int AS open FROM public.sub_accounts s
                              WHERE s.account_id = r.account_id AND s.deleted_at IS NULL AND s.paused_at IS NULL) n
        WHERE r.account_id = p_account_id AND r.status IN ('trialing', 'active', 'past_due')
          AND p.sub_account_limit IS NOT NULL AND (n.open >= p.sub_account_limit OR
               (p_new_admission AND n.open + billing.reserved_workspaces(r.account_id) >= p.sub_account_limit))),
      billing.no_plan_refusal(p_account_id))
  $$;
REVOKE ALL ON FUNCTION billing.workspace_room_refusal(uuid, boolean) FROM PUBLIC;

CREATE OR REPLACE FUNCTION billing.room_refusal(p_account_id uuid) RETURNS text
  LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
    SELECT billing.workspace_room_refusal(p_account_id, true)
$$;
