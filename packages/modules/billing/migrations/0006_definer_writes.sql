-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION billing.require_own(p_account_id uuid) RETURNS void
  LANGUAGE plpgsql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF tenancy.account_id() IS NOT NULL THEN
    IF tenancy.account_id() <> p_account_id OR tenancy.sub_account_id() IS NOT NULL THEN
      RAISE EXCEPTION 'an Account''s billing is changed only at its own Account scope' USING ERRCODE = 'insufficient_privilege';
    END IF;
  ELSIF NOT pg_has_role(session_user, 'mados_migrator', 'USAGE') THEN
    RAISE EXCEPTION 'an Account''s billing is changed only at its own Account scope' USING ERRCODE = 'insufficient_privilege';
  END IF;
END
$$;
REVOKE ALL ON FUNCTION billing.require_own(uuid) FROM PUBLIC;

CREATE FUNCTION billing.invoice_paid(p_account_id uuid, p_id uuid, p_at timestamptz, p_payment_id text, p_paid_with jsonb, p_receipt_id uuid)
  RETURNS SETOF billing.invoices
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  PERFORM billing.require_own(p_account_id);
  RETURN QUERY
    UPDATE billing.invoices i
       SET status = 'paid', paid_at = p_at, payment_id = p_payment_id, paid_with = p_paid_with, receipt_id = p_receipt_id, next_attempt_at = NULL,
           attempts = i.attempts || jsonb_build_array(jsonb_build_object(
             'at', to_char(p_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'outcome', 'paid', 'reason', NULL))
     WHERE i.account_id = p_account_id AND i.id = p_id AND i.status = 'open' AND (p_payment_id IS NOT NULL OR i.total_micros <= 0)
    RETURNING i.*;
END
$$;
REVOKE ALL ON FUNCTION billing.invoice_paid(uuid, uuid, timestamptz, text, jsonb, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION billing.invoice_paid(uuid, uuid, timestamptz, text, jsonb, uuid) TO mados_app;

CREATE FUNCTION billing.lift_suspension(p_account_id uuid) RETURNS void
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_for text;
BEGIN
  PERFORM billing.require_own(p_account_id);
  SELECT suspended_for INTO v_for FROM public.accounts WHERE id = p_account_id FOR UPDATE;
  IF v_for IS NULL THEN
    RETURN;
  END IF;
  IF v_for = 'unpaid' AND EXISTS (SELECT 1 FROM billing.invoices WHERE account_id = p_account_id AND status = 'open') THEN
    RAISE EXCEPTION 'the Account stays suspended while an invoice is open' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF v_for = 'ended' AND NOT EXISTS (SELECT 1 FROM billing.accounts WHERE account_id = p_account_id AND status IN ('trialing', 'active', 'past_due')) THEN
    RAISE EXCEPTION 'the Account stays suspended until a Plan is started' USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE public.accounts SET suspended_at = NULL, suspended_for = NULL WHERE id = p_account_id;
END
$$;
REVOKE ALL ON FUNCTION billing.lift_suspension(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION billing.lift_suspension(uuid) TO mados_app;

CREATE FUNCTION billing.accounts_invoice_prefix() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_prefix text;
BEGIN
  LOOP
    v_prefix := lpad(upper(to_hex(nextval('billing.invoice_prefix'))), 6, '0');
    EXIT WHEN NOT EXISTS (SELECT 1 FROM billing.accounts WHERE invoice_prefix = v_prefix);
  END LOOP;
  NEW.invoice_prefix := v_prefix;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION billing.accounts_invoice_prefix() FROM PUBLIC;
CREATE TRIGGER accounts_invoice_prefix BEFORE INSERT ON billing.accounts
  FOR EACH ROW EXECUTE FUNCTION billing.accounts_invoice_prefix();
ALTER TABLE billing.accounts ALTER COLUMN invoice_prefix DROP DEFAULT;
REVOKE ALL ON SEQUENCE billing.invoice_prefix FROM mados_app;

ALTER TABLE billing.invoices ALTER COLUMN status SET DEFAULT 'open';
REVOKE INSERT, UPDATE ON billing.accounts, billing.invoices FROM mados_app;
GRANT INSERT (account_id, subscription_id, created_at) ON billing.accounts TO mados_app;
GRANT UPDATE (status, plan_id, started_at, trial_started_at, trial_ends_at, trial_used, anchor, period_start, period_end, allowance, cancel_at,
              card, card_ref, details, credit_micros, currency, past_due_since, suspends_at, due_at, next_number, version, details_version)
  ON billing.accounts TO mados_app;
GRANT INSERT (account_id, id, number, kind, period_key, period_start, period_end, issued_at, lines, currency, subtotal_micros, tax_micros, total_micros, billed_to)
  ON billing.invoices TO mados_app;
GRANT UPDATE (attempts, first_failed_at, next_attempt_at) ON billing.invoices TO mados_app;
