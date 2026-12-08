-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE billing.plans (
  id text PRIMARY KEY,
  price_micros bigint NOT NULL CHECK (price_micros >= 0),
  currency text NOT NULL,
  included_sub_accounts int CHECK (included_sub_accounts >= 0),
  trial_days int NOT NULL CHECK (trial_days >= 0)
);
ALTER TABLE billing.plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing.plans FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON billing.plans TO mados_migrator USING (true) WITH CHECK (true);

CREATE TABLE billing.payments (
  payment_id text PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES public.accounts (id),
  invoice_id uuid NOT NULL,
  amount_micros bigint NOT NULL CHECK (amount_micros > 0),
  currency text NOT NULL,
  confirmed_at timestamptz NOT NULL
);
ALTER TABLE billing.payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing.payments FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON billing.payments TO mados_migrator USING (true) WITH CHECK (true);
INSERT INTO tenancy.purge_keeps (relation, rows, why) VALUES
  ('billing.payments', NULL, 'The payments of our invoices to the Account, kept with the invoices.');

ALTER TABLE billing.invoices ADD COLUMN plan_id text;
GRANT INSERT (plan_id) ON billing.invoices TO mados_app;

ALTER TABLE billing.accounts ADD COLUMN card_changed_at timestamptz;

REVOKE UPDATE ON billing.accounts FROM mados_app;
GRANT UPDATE (cancel_at, card, card_ref, card_changed_at, details, details_version, version, next_number) ON billing.accounts TO mados_app;

CREATE OR REPLACE FUNCTION billing.invoice_paid(p_account_id uuid, p_id uuid, p_at timestamptz, p_payment_id text, p_paid_with jsonb, p_receipt_id uuid)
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
     WHERE i.account_id = p_account_id AND i.id = p_id AND i.status = 'open'
       AND ((i.total_micros <= 0 AND p_payment_id IS NULL) OR EXISTS (
         SELECT 1 FROM billing.payments p
         WHERE p.payment_id = p_payment_id AND p.account_id = p_account_id AND p.invoice_id = p_id
           AND p.amount_micros = i.total_micros AND p.currency = i.currency))
    RETURNING i.*;
END
$$;

CREATE FUNCTION billing.accounts_due() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  NEW.due_at := (
    SELECT min(t) FROM unnest(ARRAY[
      CASE WHEN NEW.status = 'trialing' THEN NEW.trial_ends_at END,
      CASE WHEN NEW.status IN ('active', 'past_due') THEN NEW.period_end END,
      CASE WHEN NEW.status = 'past_due' AND (SELECT a.suspended_for FROM public.accounts a WHERE a.id = NEW.account_id) IS DISTINCT FROM 'unpaid' THEN NEW.suspends_at END
    ] || ARRAY(SELECT i.next_attempt_at FROM billing.invoices i WHERE i.account_id = NEW.account_id AND i.status = 'open' AND i.next_attempt_at IS NOT NULL)) AS t);
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION billing.accounts_due() FROM PUBLIC;
CREATE TRIGGER accounts_due BEFORE INSERT OR UPDATE ON billing.accounts FOR EACH ROW EXECUTE FUNCTION billing.accounts_due();

CREATE FUNCTION billing.start_trial(p_account_id uuid, p_plan_id text, p_at timestamptz) RETURNS void
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v billing.plans;
BEGIN
  PERFORM billing.require_own(p_account_id);
  SELECT * INTO v FROM billing.plans WHERE id = p_plan_id;
  IF NOT FOUND OR v.trial_days = 0 THEN
    RAISE EXCEPTION 'Plan % has no trial', p_plan_id USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE billing.accounts
     SET status = 'trialing', plan_id = p_plan_id, started_at = coalesce(started_at, p_at), trial_started_at = p_at,
         trial_ends_at = p_at + make_interval(days => v.trial_days), trial_used = true, anchor = NULL, period_start = NULL, period_end = NULL,
         allowance = coalesce(v.included_sub_accounts, 0), cancel_at = NULL, past_due_since = NULL, suspends_at = NULL
   WHERE account_id = p_account_id AND status IN ('none', 'ended') AND NOT trial_used;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'a trial is once per Account, with no Plan running' USING ERRCODE = 'insufficient_privilege';
  END IF;
END
$$;

CREATE FUNCTION billing.start_paid(p_account_id uuid, p_invoice_id uuid) RETURNS void
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  SET timezone = 'UTC'
  AS $$
DECLARE
  i billing.invoices;
  v billing.plans;
  v_plan_line bigint;
  v_credit bigint;
BEGIN
  PERFORM billing.require_own(p_account_id);
  SELECT * INTO i FROM billing.invoices WHERE account_id = p_account_id AND id = p_invoice_id AND kind = 'start' AND status = 'paid';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'a Plan starts only from its paid start invoice' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT * INTO v FROM billing.plans WHERE id = i.plan_id;
  SELECT coalesce(sum((l -> 'amount' ->> 'amountMicros')::bigint) FILTER (WHERE l ->> 'kind' = 'plan'), 0),
         coalesce(-sum((l -> 'amount' ->> 'amountMicros')::bigint) FILTER (WHERE l ->> 'kind' = 'credit'), 0)
    INTO v_plan_line, v_credit FROM jsonb_array_elements(i.lines) l;
  IF v.id IS NULL OR v_plan_line <> v.price_micros OR i.period_end <> i.period_start + interval '1 month' OR v_credit < 0 THEN
    RAISE EXCEPTION 'that start invoice does not bill its Plan for one month' USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE billing.accounts
     SET status = 'active', plan_id = i.plan_id, started_at = coalesce(started_at, i.period_start), anchor = i.period_start,
         period_start = i.period_start, period_end = i.period_end, allowance = coalesce(v.included_sub_accounts, 0), trial_used = true,
         cancel_at = NULL, past_due_since = NULL, suspends_at = NULL, credit_micros = credit_micros - v_credit
   WHERE account_id = p_account_id AND status IN ('none', 'ended') AND credit_micros >= v_credit;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'a Plan is already running, or the invoice took more credit than the Account held' USING ERRCODE = 'insufficient_privilege';
  END IF;
END
$$;

CREATE FUNCTION billing.change_plan(p_account_id uuid, p_plan_id text, p_credit_micros bigint, p_invoice_id uuid) RETURNS void
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  r billing.accounts;
  v_old billing.plans;
  v_new billing.plans;
  v_charged bigint;
BEGIN
  PERFORM billing.require_own(p_account_id);
  SELECT * INTO r FROM billing.accounts WHERE account_id = p_account_id FOR UPDATE;
  SELECT * INTO v_old FROM billing.plans WHERE id = r.plan_id;
  SELECT * INTO v_new FROM billing.plans WHERE id = p_plan_id;
  IF r.status NOT IN ('trialing', 'active', 'past_due') OR v_old.id IS NULL OR v_new.id IS NULL OR v_new.id = v_old.id THEN
    RAISE EXCEPTION 'a Plan changes only from a running Plan to another' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_credit_micros < 0 OR (p_credit_micros > 0 AND p_credit_micros > v_old.price_micros - v_new.price_micros) THEN
    RAISE EXCEPTION 'a change of Plan credits no more than the difference in price' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF v_new.price_micros > v_old.price_micros AND r.status <> 'trialing' THEN
    SELECT coalesce(sum((l -> 'amount' ->> 'amountMicros')::bigint), 0) INTO v_charged
      FROM billing.invoices i, jsonb_array_elements(i.lines) l
     WHERE i.account_id = p_account_id AND i.id = p_invoice_id AND i.kind = 'proration' AND i.status = 'paid' AND i.plan_id = p_plan_id
       AND l ->> 'kind' = 'proration';
    IF p_invoice_id IS NULL OR v_charged <= 0 OR v_charged > v_new.price_micros - v_old.price_micros THEN
      RAISE EXCEPTION 'a dearer Plan needs its paid change-of-Plan invoice' USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;
  UPDATE billing.accounts
     SET plan_id = p_plan_id, allowance = greatest(allowance, coalesce(v_new.included_sub_accounts, 0)), credit_micros = credit_micros + p_credit_micros
   WHERE account_id = p_account_id;
END
$$;

CREATE FUNCTION billing.settle_up(p_account_id uuid) RETURNS void
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  PERFORM billing.require_own(p_account_id);
  IF EXISTS (SELECT 1 FROM billing.invoices WHERE account_id = p_account_id AND status = 'open') THEN
    RETURN;
  END IF;
  UPDATE billing.accounts
     SET status = CASE WHEN status = 'past_due' THEN 'active' ELSE status END, past_due_since = NULL, suspends_at = NULL
   WHERE account_id = p_account_id;
  IF (SELECT suspended_for FROM public.accounts WHERE id = p_account_id) = 'unpaid' THEN
    PERFORM billing.lift_suspension(p_account_id);
  END IF;
END
$$;

REVOKE ALL ON FUNCTION billing.start_trial(uuid, text, timestamptz), billing.start_paid(uuid, uuid), billing.change_plan(uuid, text, bigint, uuid), billing.settle_up(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION billing.start_trial(uuid, text, timestamptz), billing.start_paid(uuid, uuid), billing.change_plan(uuid, text, bigint, uuid), billing.settle_up(uuid) TO mados_app;
