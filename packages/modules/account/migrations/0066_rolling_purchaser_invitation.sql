-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION account_signup_invitation_evidence(p_account uuid, p_signup uuid, p_tx xid8)
RETURNS TABLE (account_id uuid, signup_id uuid, invitation_id uuid)
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RETURN QUERY WITH issued AS (
    SELECT s.account_id, s.id AS signup_id, s.sub_account_id, s.email, s.set_up_at,
           p.brand_id, min(i.data ->> 'invitationId') AS invitation_id
      FROM public.plan_signups s
      JOIN public.client_plans p ON p.account_id = s.account_id AND p.id = s.client_plan_id
      JOIN public.outbox_events e ON e.account_id = s.account_id AND e.sub_account_id IS NULL
       AND e.event_type = 'client-plans.signup.set-up' AND e.data ->> 'signupId' = s.id::text
      JOIN public.outbox_events i ON i.txid = e.txid AND i.account_id = s.account_id
       AND i.sub_account_id = s.sub_account_id AND i.event_type = 'users.invited'
       AND lower(i.data ->> 'email') = lower(s.email)
     WHERE s.purchaser_invitation_id IS NULL AND s.paid_at IS NOT NULL AND s.set_up_at IS NOT NULL
       AND (p_account IS NULL OR s.account_id = p_account)
       AND (p_signup IS NULL OR s.id = p_signup)
       AND (p_tx IS NULL OR e.txid = p_tx)
     GROUP BY s.account_id, s.id, s.sub_account_id, s.email, s.set_up_at, p.brand_id
    HAVING count(*) = count(i.data ->> 'invitationId') AND count(DISTINCT i.data ->> 'invitationId') = 1
  )
  SELECT issued.account_id, issued.signup_id, invitation.id
    FROM issued JOIN public.platform_objects invitation
      ON invitation.account_id = issued.account_id AND invitation.sub_account_id = issued.sub_account_id
     AND invitation.id::text = issued.invitation_id AND invitation.kind = 'invitation'
     AND invitation.created_at = issued.set_up_at
     AND invitation.data -> 'role' ->> 'builtIn' = 'admin'
     AND invitation.data ->> 'brandId' = issued.brand_id::text
     AND lower(invitation.data ->> 'email') = lower(issued.email);
END $$;
REVOKE ALL ON FUNCTION account_signup_invitation_evidence(uuid, uuid, xid8) FROM PUBLIC;

CREATE FUNCTION account_finish_legacy_purchaser_invitation() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  UPDATE public.plan_signups s SET purchaser_invitation_id = proof.invitation_id
    FROM public.account_signup_invitation_evidence(NEW.account_id, NEW.id, pg_current_xact_id()) proof
   WHERE s.account_id = proof.account_id AND s.id = proof.signup_id AND s.purchaser_invitation_id IS NULL;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION account_finish_legacy_purchaser_invitation() FROM PUBLIC;
CREATE CONSTRAINT TRIGGER account_finish_legacy_purchaser_invitation
  AFTER UPDATE OF set_up_at ON public.plan_signups DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (OLD.set_up_at IS NULL AND NEW.set_up_at IS NOT NULL AND NEW.paid_at IS NOT NULL
    AND NEW.sub_account_id IS NOT NULL AND NEW.purchaser_invitation_id IS NULL)
  EXECUTE FUNCTION account_finish_legacy_purchaser_invitation();

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.plan_signups WHERE paid_at IS NOT NULL
             AND set_up_at IS NOT NULL AND purchaser_invitation_id IS NULL) THEN
    UPDATE public.plan_signups s SET purchaser_invitation_id = proof.invitation_id
      FROM public.account_signup_invitation_evidence(NULL, NULL, NULL) proof
     WHERE s.account_id = proof.account_id AND s.id = proof.signup_id AND s.purchaser_invitation_id IS NULL;
  END IF;
END $$;
