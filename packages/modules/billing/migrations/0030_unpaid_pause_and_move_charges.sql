-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE OR REPLACE FUNCTION billing.accounts_due() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_unpaid boolean := (SELECT a.suspended_for FROM public.accounts a WHERE a.id = NEW.account_id) IS NOT DISTINCT FROM 'unpaid';
BEGIN
  NEW.due_at := (
    SELECT min(t) FROM unnest(ARRAY[
      CASE WHEN NEW.status = 'trialing' THEN NEW.trial_ends_at END,
      CASE WHEN NEW.status = 'active' OR (NEW.status = 'past_due' AND (NOT v_unpaid OR NEW.cancel_at IS NOT NULL)) THEN NEW.period_end END,
      CASE WHEN NEW.status = 'past_due' AND NOT v_unpaid THEN NEW.suspends_at END
    ] || ARRAY(SELECT i.next_attempt_at FROM billing.invoices i WHERE i.account_id = NEW.account_id AND i.status = 'open' AND i.next_attempt_at IS NOT NULL)) AS t);
  RETURN NEW;
END
$$;
UPDATE billing.accounts b SET due_at = NULL FROM public.accounts a WHERE a.id = b.account_id AND a.suspended_for = 'unpaid';

CREATE OR REPLACE FUNCTION billing.settle_up(p_account_id uuid) RETURNS void
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_now timestamptz := billing.now();
  v_unpaid boolean;
BEGIN
  PERFORM billing.require_own(p_account_id);
  IF EXISTS (SELECT 1 FROM billing.invoices WHERE account_id = p_account_id AND status = 'open') THEN
    RETURN;
  END IF;
  v_unpaid := (SELECT suspended_for FROM public.accounts WHERE id = p_account_id) IS NOT DISTINCT FROM 'unpaid';
  IF v_unpaid THEN
    PERFORM billing.lift_suspension(p_account_id);
  END IF;
  UPDATE billing.accounts
     SET status = CASE WHEN status = 'past_due' THEN 'active' ELSE status END, past_due_since = NULL, suspends_at = NULL
   WHERE account_id = p_account_id;
  IF v_unpaid THEN
    UPDATE billing.accounts
       SET anchor = v_now, billing_interval = coalesce(next_interval, billing_interval), next_interval = NULL,
           interval_steps = billing.interval_start(coalesce(next_interval, billing_interval))
     WHERE account_id = p_account_id AND status IN ('active', 'past_due') AND period_end IS NOT NULL AND period_end <= v_now;
  END IF;
END
$$;

CREATE OR REPLACE FUNCTION billing.void_unpaid(p_account_id uuid) RETURNS integer
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  r billing.accounts;
  v_voided integer;
  v_credit bigint;
BEGIN
  PERFORM billing.require_own(p_account_id);
  SELECT * INTO r FROM billing.accounts WHERE account_id = p_account_id FOR UPDATE;
  IF r.account_id IS NULL OR r.status <> 'past_due' THEN
    RAISE EXCEPTION 'only a past-due Plan''s unpaid invoices are voided' USING ERRCODE = 'insufficient_privilege';
  END IF;
  WITH voided AS (
    UPDATE billing.invoices i SET status = 'void', next_attempt_at = NULL
     WHERE i.account_id = p_account_id AND i.status = 'open' AND i.paid_at IS NULL AND i.payment_id IS NULL
       AND i.kind IN ('renewal', 'start', 'last')
       AND NOT EXISTS (SELECT 1 FROM billing.open_charge_attempts a WHERE a.account_id = i.account_id AND a.invoice_id = i.id)
       AND NOT EXISTS (SELECT 1 FROM billing.start_charge_attempts a WHERE a.account_id = i.account_id AND a.invoice ->> 'id' = i.id::text)
       AND NOT EXISTS (SELECT 1 FROM billing.payments p WHERE p.account_id = i.account_id AND p.invoice_id = i.id)
    RETURNING i.id, i.kind, i.lines)
  SELECT count(DISTINCT v.id),
         coalesce(-sum((l -> 'amount' ->> 'amountMicros')::bigint) FILTER (WHERE l ->> 'kind' = 'credit' AND v.kind IN ('renewal', 'last')), 0)
    INTO v_voided, v_credit
    FROM voided v LEFT JOIN LATERAL jsonb_array_elements(v.lines) l ON true;
  IF EXISTS (SELECT 1 FROM billing.invoices WHERE account_id = p_account_id AND status = 'open') THEN
    RAISE EXCEPTION 'an invoice the move does not void is still owed' USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE billing.accounts
     SET status = 'ended', past_due_since = NULL, suspends_at = NULL, cancel_at = NULL, credit_micros = credit_micros + v_credit
   WHERE account_id = p_account_id;
  RETURN v_voided;
END
$$;

ALTER TABLE billing.start_charge_attempts ADD COLUMN sent_at timestamptz;
ALTER TABLE billing.resale_charge_attempts ADD COLUMN sent_at timestamptz;
ALTER TABLE billing.open_charge_attempts ADD COLUMN sent_at timestamptz;

CREATE OR REPLACE FUNCTION billing.start_paid(p_account_id uuid, p_invoice_id uuid) RETURNS void
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  SET timezone = 'UTC'
  AS $$
DECLARE
  i billing.invoices;
  v billing.plans;
  v_credit bigint;
  v_at timestamptz := billing.now();
  v_interval text;
BEGIN
  PERFORM billing.require_own(p_account_id);
  SELECT * INTO i FROM billing.invoices WHERE account_id = p_account_id AND id = p_invoice_id AND kind = 'start' AND status = 'paid' AND applied_at IS NULL FOR UPDATE;
  SELECT * INTO v FROM billing.plans WHERE id = i.plan_id;
  IF i.id IS NULL OR v.id IS NULL THEN
    RAISE EXCEPTION 'a Plan starts only from its paid start invoice, once' USING ERRCODE = 'insufficient_privilege';
  END IF;
  v_interval := CASE WHEN i.period_end >= i.period_start + interval '12 months' THEN 'year' ELSE 'month' END;
  SELECT coalesce(-sum((l -> 'amount' ->> 'amountMicros')::bigint) FILTER (WHERE l ->> 'kind' = 'credit'), 0) INTO v_credit FROM jsonb_array_elements(i.lines) l;
  UPDATE billing.accounts a
     SET status = 'active', plan_id = i.plan_id, started_at = coalesce(started_at, v_at), anchor = v_at,
         period_start = v_at, period_end = v_at + make_interval(months => billing.interval_months(v_interval)),
         allowance = coalesce(v.included_sub_accounts, 0), trial_used = true,
         cancel_at = NULL, past_due_since = NULL, suspends_at = NULL, credit_micros = credit_micros - v_credit,
         billing_interval = v_interval, next_interval = NULL, interval_steps = billing.interval_start(v_interval),
         period_billed_micros = (SELECT sum((l -> 'amount' ->> 'amountMicros')::bigint) FROM jsonb_array_elements(i.lines) l WHERE l ->> 'kind' = 'plan')
   WHERE account_id = p_account_id AND credit_micros >= v_credit
     AND (status IN ('none', 'ended') OR (status = 'active' AND billing.plan_is_free(a.plan_id)));
  IF NOT FOUND THEN
    RAISE EXCEPTION 'a paid Plan is already running, or the credit the invoice took is gone' USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE billing.invoices SET applied_at = v_at WHERE account_id = p_account_id AND id = p_invoice_id;
END
$$;

CREATE TABLE billing.proration_charge_attempts (
  account_id uuid PRIMARY KEY REFERENCES public.accounts (id),
  invoice jsonb NOT NULL,
  provider text NOT NULL,
  charge_key text NOT NULL,
  card_ref text NOT NULL,
  card jsonb,
  asked_at timestamptz NOT NULL,
  sent_at timestamptz,
  refund_id text,
  refund_tries int NOT NULL DEFAULT 0
);
ALTER TABLE billing.proration_charge_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing.proration_charge_attempts FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON billing.proration_charge_attempts TO mados_migrator USING (true) WITH CHECK (true);
INSERT INTO secrets.plain_columns (relation, column_name, why) VALUES
  ('billing.proration_charge_attempts', 'card_ref', 'The saved card reference a change of Plan''s charge was asked with, chargeable only with our payment provider key.');
INSERT INTO tenancy.purge_keeps (relation, rows, why) VALUES
  ('billing.proration_charge_attempts', NULL, 'An unresolved change of Plan payment and its original invoice, kept until the charge is settled.');

CREATE FUNCTION billing.finish_proration_charge() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  DELETE FROM billing.proration_charge_attempts WHERE account_id = NEW.account_id AND invoice ->> 'id' = NEW.id::text;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION billing.finish_proration_charge() FROM PUBLIC;
CREATE TRIGGER finish_proration_charge AFTER UPDATE OF applied_at ON billing.invoices
  FOR EACH ROW WHEN (NEW.kind = 'proration' AND NEW.applied_at IS NOT NULL)
  EXECUTE FUNCTION billing.finish_proration_charge();

CREATE OR REPLACE FUNCTION billing.issue_proration(p_account_id uuid, p_plan_id text) RETURNS SETOF billing.invoices
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  SET timezone = 'UTC'
  AS $$
DECLARE
  r billing.accounts;
  quoted billing.invoices;
  v_old billing.plans;
  v_new billing.plans;
  v_old_price bigint;
  v_new_price bigint;
  v_at timestamptz := billing.now();
  v_charged bigint;
BEGIN
  PERFORM billing.require_own(p_account_id);
  SELECT * INTO r FROM billing.accounts WHERE account_id = p_account_id FOR UPDATE;
  SELECT * INTO v_old FROM billing.plans WHERE id = r.plan_id;
  SELECT * INTO v_new FROM billing.plans WHERE id = p_plan_id;
  IF r.status NOT IN ('active', 'past_due') OR v_old.id IS NULL OR v_new.id IS NULL OR v_new.id = v_old.id THEN
    RETURN;
  END IF;
  SELECT q.* INTO quoted FROM billing.proration_charge_attempts a,
    LATERAL jsonb_populate_record(NULL::billing.invoices, a.invoice) q WHERE a.account_id = p_account_id;
  IF FOUND THEN
    IF quoted.plan_id IS DISTINCT FROM v_new.id OR quoted.from_plan_id IS DISTINCT FROM v_old.id THEN
      RAISE EXCEPTION 'another change of Plan still awaits its payment' USING ERRCODE = 'insufficient_privilege';
    END IF;
    PERFORM billing.take_founding_place(p_account_id, v_new.id);
    RETURN QUERY
      INSERT INTO billing.invoices (account_id, id, number, kind, from_plan_id, plan_id, status, period_start, period_end, issued_at, lines, currency, subtotal_micros, tax_micros, total_micros, billed_to)
      VALUES (p_account_id, quoted.id, billing.next_invoice_number(p_account_id), 'proration', quoted.from_plan_id, quoted.plan_id, 'open', quoted.period_start, quoted.period_end, quoted.issued_at,
              quoted.lines, quoted.currency, 0, quoted.tax_micros, 0, quoted.billed_to)
      RETURNING *;
    RETURN;
  END IF;
  IF r.period_start IS NULL OR r.period_end IS NULL OR r.period_end <= v_at THEN
    RETURN;
  END IF;
  PERFORM billing.take_founding_place(p_account_id, v_new.id);
  v_old_price := billing.period_billed(r);
  v_new_price := billing.period_price(p_account_id, v_new.id, r.billing_interval);
  IF v_new_price <= v_old_price THEN
    RETURN;
  END IF;
  v_charged := billing.share(v_new_price - v_old_price, extract(epoch FROM r.period_end - v_at) * 1000, extract(epoch FROM r.period_end - r.period_start) * 1000, r.currency);
  IF v_charged <= 0 THEN
    RETURN;
  END IF;
  RETURN QUERY
    INSERT INTO billing.invoices (account_id, id, number, kind, from_plan_id, plan_id, status, period_start, period_end, issued_at, lines, currency, subtotal_micros, tax_micros, total_micros, billed_to)
    VALUES (p_account_id, gen_random_uuid(), billing.next_invoice_number(p_account_id), 'proration', v_old.id, v_new.id, 'open', r.period_start, r.period_end, v_at,
            jsonb_build_array(jsonb_build_object('kind', 'proration', 'description', v_old.name || ' to ' || v_new.name || ' Plan, ' || to_char(v_at, 'YYYY-MM-DD') || ' to ' || to_char(r.period_end, 'YYYY-MM-DD'),
              'amount', jsonb_build_object('amountMicros', v_charged, 'currency', r.currency), 'subAccountId', NULL, 'usage', NULL)),
            r.currency, 0, billing.share(v_charged, billing.tax_bps(p_account_id, r.details), 10000, r.currency), 0, r.details)
    RETURNING *;
END
$$;

CREATE OR REPLACE FUNCTION billing.change_plan(p_account_id uuid, p_plan_id text, p_invoice_id uuid) RETURNS bigint
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  SET timezone = 'UTC'
  AS $$
DECLARE
  r billing.accounts;
  v_old billing.plans;
  v_new billing.plans;
  v_old_price bigint;
  v_new_price bigint;
  v_at timestamptz := billing.now();
  v_running boolean;
  v_owed bigint := 0;
  v_credit bigint := 0;
BEGIN
  PERFORM billing.require_own(p_account_id);
  SELECT * INTO r FROM billing.accounts WHERE account_id = p_account_id FOR UPDATE;
  SELECT * INTO v_old FROM billing.plans WHERE id = r.plan_id;
  SELECT * INTO v_new FROM billing.plans WHERE id = p_plan_id;
  IF r.status NOT IN ('trialing', 'active', 'past_due') OR v_old.id IS NULL OR v_new.id IS NULL OR v_new.id = v_old.id THEN
    RAISE EXCEPTION 'a Plan changes only from a running Plan to another' USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM billing.take_founding_place(p_account_id, v_new.id);
  v_old_price := billing.period_billed(r);
  v_new_price := billing.period_price(p_account_id, v_new.id, r.billing_interval);
  v_running := r.status <> 'trialing' AND r.period_start IS NOT NULL AND r.period_end IS NOT NULL AND r.period_end > v_at;
  IF v_running AND r.status = 'active' AND v_new_price <= v_old_price THEN
    UPDATE billing.founding_places SET paid_at = v_at WHERE account_id = p_account_id AND plan_id = v_new.id AND left_at IS NULL AND paid_at IS NULL;
  END IF;
  IF v_running AND v_new_price > v_old_price THEN
    v_owed := billing.share(v_new_price - v_old_price, extract(epoch FROM r.period_end - v_at) * 1000, extract(epoch FROM r.period_end - r.period_start) * 1000, r.currency);
  END IF;
  IF v_owed > 0 THEN
    UPDATE billing.invoices SET applied_at = v_at
     WHERE account_id = p_account_id AND id = p_invoice_id AND kind = 'proration' AND status = 'paid' AND applied_at IS NULL
       AND from_plan_id = v_old.id AND plan_id = v_new.id AND period_start = r.period_start AND period_end = r.period_end AND subtotal_micros >= v_owed;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'a dearer Plan needs the paid change invoice for this move' USING ERRCODE = 'insufficient_privilege';
    END IF;
  ELSIF v_running AND v_new_price < v_old_price AND r.status = 'active' THEN
    v_credit := billing.share(v_old_price - v_new_price, extract(epoch FROM r.period_end - v_at) * 1000, extract(epoch FROM r.period_end - r.period_start) * 1000, r.currency);
  END IF;
  IF r.status = 'trialing' AND billing.plan_is_free(p_plan_id) THEN
    UPDATE billing.accounts
       SET plan_id = p_plan_id, status = 'active', trial_ends_at = v_at, anchor = v_at, period_start = v_at, period_end = v_at + interval '1 month',
           allowance = coalesce(v_new.included_sub_accounts, 0), cancel_at = NULL, billing_interval = 'month', next_interval = NULL, interval_steps = '[]'::jsonb,
           period_billed_micros = 0
     WHERE account_id = p_account_id;
    RETURN 0;
  END IF;
  UPDATE billing.accounts
     SET plan_id = p_plan_id, allowance = greatest(allowance, coalesce(v_new.included_sub_accounts, 0)), credit_micros = credit_micros + v_credit,
         cancel_at = CASE WHEN billing.plan_is_free(p_plan_id) THEN NULL ELSE cancel_at END,
         period_billed_micros = CASE WHEN v_running THEN v_new_price ELSE period_billed_micros END,
         billing_interval = CASE WHEN r.status = 'trialing' AND v_new.annual_months IS NULL THEN 'month' ELSE billing_interval END,
         interval_steps = CASE WHEN r.status = 'trialing' AND v_new.annual_months IS NULL THEN '[]'::jsonb ELSE interval_steps END,
         next_interval = CASE WHEN r.status <> 'trialing' AND v_new.annual_months IS NULL AND (r.billing_interval = 'year' OR r.next_interval = 'year') THEN 'month'
                              WHEN v_new.annual_months IS NULL THEN NULL ELSE next_interval END
   WHERE account_id = p_account_id;
  RETURN v_credit;
END
$$;
