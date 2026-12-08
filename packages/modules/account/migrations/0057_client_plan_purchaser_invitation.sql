-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE plan_signups ADD COLUMN purchaser_invitation_id uuid;
CREATE INDEX plan_signups_purchaser_business ON plan_signups (account_id, sub_account_id) WHERE purchaser_invitation_id IS NOT NULL;

WITH issued AS (
  SELECT s.account_id, s.id, min(i.data ->> 'invitationId') AS invitation_id
    FROM public.plan_signups s
    JOIN public.outbox_events e ON e.account_id = s.account_id AND e.event_type = 'client-plans.signup.set-up'
      AND e.data ->> 'signupId' = s.id::text
    JOIN public.outbox_events i ON i.txid = e.txid AND i.account_id = s.account_id AND i.sub_account_id = s.sub_account_id
      AND i.event_type = 'users.invited' AND lower(i.data ->> 'email') = lower(s.email)
   WHERE s.paid_at IS NOT NULL AND s.set_up_at IS NOT NULL
     AND (i.data ->> 'invitationId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
   GROUP BY s.account_id, s.id HAVING count(DISTINCT i.data ->> 'invitationId') = 1
)
UPDATE public.plan_signups s SET purchaser_invitation_id = issued.invitation_id::uuid
  FROM issued WHERE s.account_id = issued.account_id AND s.id = issued.id;

CREATE FUNCTION account_bind_purchaser_invitation(p_signup uuid, p_invitation uuid) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
BEGIN
  UPDATE public.plan_signups s SET purchaser_invitation_id = p_invitation
    FROM public.client_plans p, public.platform_objects i
   WHERE t.sub_account_id IS NULL AND s.account_id = t.account_id AND s.id = p_signup
     AND s.paid_at IS NOT NULL AND s.set_up_at IS NULL AND s.purchaser_invitation_id IS NULL
     AND p.account_id = s.account_id AND p.id = s.client_plan_id
     AND ((NOT p.approve_signups AND t.principal_kind = 'workflow' AND t.principal_id = 'client-plan:' || p.id::text)
       OR (p.approve_signups AND permissions.caller_may_tool('client-plans.signups.approve')))
     AND i.account_id = s.account_id AND i.id = p_invitation AND i.sub_account_id = s.sub_account_id
     AND i.kind = 'invitation' AND i.deleted_at IS NULL AND i.created_at = now()
     AND i.data ->> 'status' = 'waiting' AND i.data -> 'role' ->> 'builtIn' = 'admin'
     AND i.data ->> 'brandId' = p.brand_id::text AND lower(i.data ->> 'email') = lower(s.email);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'the paid sign-up could not verify its purchaser invitation' USING ERRCODE = 'insufficient_privilege';
  END IF;
END
$$;
REVOKE ALL ON FUNCTION account_bind_purchaser_invitation(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION account_bind_purchaser_invitation(uuid, uuid) TO mados_app;
