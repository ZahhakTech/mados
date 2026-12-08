-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE OR REPLACE FUNCTION billing.require_own(p_account_id uuid) RETURNS void
  LANGUAGE plpgsql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_user text;
BEGIN
  IF tenancy.account_id() IS NOT NULL THEN
    IF tenancy.account_id() <> p_account_id OR tenancy.sub_account_id() IS NOT NULL THEN
      RAISE EXCEPTION 'an Account''s billing is changed only at its own Account scope' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF t.principal_kind = 'provider' THEN
      RETURN;
    END IF;
    v_user := CASE
      WHEN t.principal_kind = 'user' AND t.on_behalf_of IS NULL THEN t.principal_id
      WHEN t.principal_kind IN ('connected-assistant', 'in-app-assistant', 'routine') THEN t.on_behalf_of
    END;
    IF NOT permissions.caller_may('billing', 'edit')
       OR (v_user IS NOT NULL AND EXISTS (SELECT 1 FROM public.account_user_roles r WHERE r.account_id = p_account_id AND r.user_id::text = v_user AND r.built_in = 'user')) THEN
      RAISE EXCEPTION 'billing is changed only by the Account''s Owners and Admins, or a Role that may edit billing' USING ERRCODE = 'insufficient_privilege';
    END IF;
  ELSIF NOT pg_has_role(session_user, 'mados_migrator', 'USAGE') THEN
    RAISE EXCEPTION 'an Account''s billing is changed only at its own Account scope' USING ERRCODE = 'insufficient_privilege';
  END IF;
END
$$;
REVOKE ALL ON FUNCTION billing.require_own(uuid) FROM PUBLIC;

DROP FUNCTION billing.invoice_paid(uuid, uuid, timestamptz, text, jsonb, uuid);
CREATE FUNCTION billing.invoice_paid(p_account_id uuid, p_id uuid, p_payment_id text, p_paid_with jsonb, p_receipt_id uuid)
  RETURNS SETOF billing.invoices
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_at timestamptz := billing.now();
BEGIN
  PERFORM billing.require_own(p_account_id);
  RETURN QUERY
    UPDATE billing.invoices i
       SET status = 'paid', paid_at = v_at, payment_id = p_payment_id, paid_with = p_paid_with, receipt_id = p_receipt_id, next_attempt_at = NULL,
           attempts = i.attempts || jsonb_build_array(jsonb_build_object(
             'at', to_char(v_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'outcome', 'paid', 'reason', NULL))
     WHERE i.account_id = p_account_id AND i.id = p_id AND i.status = 'open'
       AND ((i.total_micros <= 0 AND p_payment_id IS NULL) OR EXISTS (
         SELECT 1 FROM billing.payments p
         WHERE p.payment_id = p_payment_id AND p.account_id = p_account_id AND p.invoice_id = p_id
           AND p.amount_micros = i.total_micros AND p.currency = i.currency))
    RETURNING i.*;
END
$$;
REVOKE ALL ON FUNCTION billing.invoice_paid(uuid, uuid, text, jsonb, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION billing.invoice_paid(uuid, uuid, text, jsonb, uuid) TO mados_app;

ALTER TABLE billing.plans ADD COLUMN sub_account_limit int CHECK (sub_account_limit >= 0);

CREATE FUNCTION billing.room_refusal(p_account_id uuid) RETURNS text
  LANGUAGE sql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT format('The %s Plan allows %s Sub-accounts open and not paused, and there are %s already. Pause or delete one first, or change the Plan.', p.name, p.sub_account_limit, n.open)
      FROM billing.accounts r
      JOIN billing.plans p ON p.id = r.plan_id
      CROSS JOIN LATERAL (SELECT count(*)::int AS open FROM public.sub_accounts s
                           WHERE s.account_id = r.account_id AND s.deleted_at IS NULL AND s.paused_at IS NULL) n
     WHERE r.account_id = p_account_id AND r.status IN ('trialing', 'active', 'past_due')
       AND p.sub_account_limit IS NOT NULL AND n.open + 1 > p.sub_account_limit
  $$;
REVOKE ALL ON FUNCTION billing.room_refusal(uuid) FROM PUBLIC;
