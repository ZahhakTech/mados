-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE billing.plans ADD COLUMN annual_months int CHECK (annual_months BETWEEN 1 AND 12);
ALTER TABLE billing.accounts ADD COLUMN billing_interval text NOT NULL DEFAULT 'month' CHECK (billing_interval IN ('month', 'year'));
ALTER TABLE billing.accounts ADD COLUMN next_interval text CHECK (next_interval IN ('month', 'year'));
ALTER TABLE billing.accounts ADD COLUMN interval_steps jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(interval_steps) = 'array');
ALTER TABLE billing.accounts ADD COLUMN period_billed_micros bigint CHECK (period_billed_micros >= 0);
UPDATE billing.accounts a
   SET period_billed_micros = (SELECT sum((l -> 'amount' ->> 'amountMicros')::bigint) FROM jsonb_array_elements(i.lines) l WHERE l ->> 'kind' = 'plan')
  FROM billing.invoices i
 WHERE i.account_id = a.account_id AND i.kind IN ('start', 'renewal') AND i.status <> 'void' AND i.plan_id = a.plan_id
   AND i.period_start = a.period_start AND i.period_end = a.period_end AND a.status IN ('active', 'past_due');

CREATE FUNCTION billing.interval_start(p_interval text) RETURNS jsonb
  LANGUAGE sql IMMUTABLE
  SET search_path = pg_catalog, pg_temp
  AS $$ SELECT CASE WHEN p_interval = 'year' THEN '[{"month": 0, "interval": "year"}]'::jsonb ELSE '[]'::jsonb END $$;
REVOKE ALL ON FUNCTION billing.interval_start(text) FROM PUBLIC;

CREATE FUNCTION billing.interval_months(p_interval text) RETURNS int
  LANGUAGE sql IMMUTABLE
  SET search_path = pg_catalog, pg_temp
  AS $$ SELECT CASE WHEN p_interval = 'year' THEN 12 ELSE 1 END $$;
REVOKE ALL ON FUNCTION billing.interval_months(text) FROM PUBLIC;

CREATE FUNCTION billing.period_price(p_account_id uuid, p_plan_id text, p_interval text) RETURNS bigint
  LANGUAGE sql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT billing.plan_price(p_account_id, p.id) * CASE WHEN p_interval = 'year' THEN coalesce(p.annual_months, 12) ELSE 1 END
      FROM billing.plans p WHERE p.id = p_plan_id
  $$;
REVOKE ALL ON FUNCTION billing.period_price(uuid, text, text) FROM PUBLIC;

CREATE FUNCTION billing.set_interval(p_account_id uuid, p_plan_id text, p_interval text) RETURNS void
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  r billing.accounts;
  v billing.plans;
BEGIN
  PERFORM billing.require_own(p_account_id);
  SELECT * INTO r FROM billing.accounts WHERE account_id = p_account_id FOR UPDATE;
  SELECT * INTO v FROM billing.plans WHERE id = p_plan_id;
  IF r.account_id IS NULL OR v.id IS NULL OR p_interval IS NULL OR p_interval NOT IN ('month', 'year') THEN
    RAISE EXCEPTION 'an interval is a month or a year, for a configured Plan' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_interval = 'year' AND v.annual_months IS NULL THEN
    RAISE EXCEPTION 'Plan % is billed by the month only', p_plan_id USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF r.status IN ('none', 'ended', 'trialing') OR (r.status = 'active' AND billing.plan_is_free(r.plan_id)) THEN
    UPDATE billing.accounts SET billing_interval = p_interval, next_interval = NULL, interval_steps = billing.interval_start(p_interval) WHERE account_id = p_account_id;
  ELSE
    UPDATE billing.accounts SET next_interval = CASE WHEN p_interval = r.billing_interval THEN NULL ELSE p_interval END WHERE account_id = p_account_id;
  END IF;
END
$$;
REVOKE ALL ON FUNCTION billing.set_interval(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION billing.set_interval(uuid, text, text) TO mados_app;

CREATE OR REPLACE FUNCTION billing.issue_start(p_account_id uuid, p_plan_id text) RETURNS SETOF billing.invoices
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  SET timezone = 'UTC'
  AS $$
DECLARE
  r billing.accounts;
  quoted billing.invoices;
  v billing.plans;
  v_at timestamptz := billing.now();
  v_end timestamptz;
  v_price bigint;
  v_credit bigint;
  v_lines jsonb;
BEGIN
  PERFORM billing.require_own(p_account_id);
  SELECT * INTO r FROM billing.accounts WHERE account_id = p_account_id FOR UPDATE;
  SELECT * INTO v FROM billing.plans WHERE id = p_plan_id;
  IF r.account_id IS NULL OR v.id IS NULL OR NOT (r.status IN ('none', 'ended') OR (r.status = 'active' AND billing.plan_is_free(r.plan_id))) THEN
    RAISE EXCEPTION 'a start invoice is for a configured Plan, with no paid Plan running' USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM billing.take_founding_place(p_account_id, p_plan_id);
  SELECT q.* INTO quoted FROM billing.start_charge_attempts a,
    LATERAL jsonb_populate_record(NULL::billing.invoices, a.invoice) q WHERE a.account_id = p_account_id;
  IF FOUND THEN
    IF quoted.plan_id IS DISTINCT FROM p_plan_id THEN
      RAISE EXCEPTION 'another Plan start still awaits its payment' USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN QUERY
      INSERT INTO billing.invoices (account_id, id, number, kind, plan_id, status, period_start, period_end, issued_at, lines, currency, subtotal_micros, tax_micros, total_micros, billed_to)
      VALUES (p_account_id, quoted.id, billing.next_invoice_number(p_account_id), 'start', p_plan_id, 'open', quoted.period_start, quoted.period_end, quoted.issued_at,
              quoted.lines, quoted.currency, 0, quoted.tax_micros, 0, quoted.billed_to)
      RETURNING *;
    RETURN;
  END IF;
  IF r.billing_interval = 'year' AND v.annual_months IS NULL THEN
    RAISE EXCEPTION 'Plan % is billed by the month only', p_plan_id USING ERRCODE = 'insufficient_privilege';
  END IF;
  v_price := billing.period_price(p_account_id, p_plan_id, r.billing_interval);
  v_end := v_at + make_interval(months => billing.interval_months(r.billing_interval));
  v_credit := least(r.credit_micros, v_price);
  v_lines := jsonb_build_array(jsonb_build_object('kind', 'plan', 'description', v.name || ' Plan, ' || to_char(v_at, 'YYYY-MM-DD') || ' to ' || to_char(v_end, 'YYYY-MM-DD'),
    'amount', jsonb_build_object('amountMicros', v_price, 'currency', v.currency), 'subAccountId', NULL, 'usage', NULL));
  IF v_credit > 0 THEN
    v_lines := v_lines || jsonb_build_array(jsonb_build_object('kind', 'credit', 'description', 'Credit from a change of Plan',
      'amount', jsonb_build_object('amountMicros', -v_credit, 'currency', v.currency), 'subAccountId', NULL, 'usage', NULL));
  END IF;
  RETURN QUERY
    INSERT INTO billing.invoices (account_id, id, number, kind, plan_id, status, period_start, period_end, issued_at, lines, currency, subtotal_micros, tax_micros, total_micros, billed_to)
    VALUES (p_account_id, gen_random_uuid(), billing.next_invoice_number(p_account_id), 'start', v.id, 'open', v_at, v_end, v_at, v_lines, v.currency, 0,
            billing.share(v_price - v_credit, billing.tax_bps(p_account_id, r.details), 10000, v.currency), 0, r.details)
    RETURNING *;
END
$$;

CREATE OR REPLACE FUNCTION billing.start_paid(p_account_id uuid, p_invoice_id uuid) RETURNS void
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  i billing.invoices;
  v billing.plans;
  v_credit bigint;
BEGIN
  PERFORM billing.require_own(p_account_id);
  SELECT * INTO i FROM billing.invoices WHERE account_id = p_account_id AND id = p_invoice_id AND kind = 'start' AND status = 'paid' AND applied_at IS NULL FOR UPDATE;
  SELECT * INTO v FROM billing.plans WHERE id = i.plan_id;
  IF i.id IS NULL OR v.id IS NULL THEN
    RAISE EXCEPTION 'a Plan starts only from its paid start invoice, once' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT coalesce(-sum((l -> 'amount' ->> 'amountMicros')::bigint) FILTER (WHERE l ->> 'kind' = 'credit'), 0) INTO v_credit FROM jsonb_array_elements(i.lines) l;
  UPDATE billing.accounts a
     SET status = 'active', plan_id = i.plan_id, started_at = coalesce(started_at, i.period_start), anchor = i.period_start,
         period_start = i.period_start, period_end = i.period_end, allowance = coalesce(v.included_sub_accounts, 0), trial_used = true,
         cancel_at = NULL, past_due_since = NULL, suspends_at = NULL, credit_micros = credit_micros - v_credit,
         billing_interval = CASE WHEN i.period_end >= i.period_start + interval '12 months' THEN 'year' ELSE 'month' END, next_interval = NULL,
         interval_steps = billing.interval_start(CASE WHEN i.period_end >= i.period_start + interval '12 months' THEN 'year' ELSE 'month' END),
         period_billed_micros = (SELECT sum((l -> 'amount' ->> 'amountMicros')::bigint) FROM jsonb_array_elements(i.lines) l WHERE l ->> 'kind' = 'plan')
   WHERE account_id = p_account_id AND credit_micros >= v_credit
     AND (status IN ('none', 'ended') OR (status = 'active' AND billing.plan_is_free(a.plan_id)));
  IF NOT FOUND THEN
    RAISE EXCEPTION 'a paid Plan is already running, or the credit the invoice took is gone' USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE billing.invoices SET applied_at = billing.now() WHERE account_id = p_account_id AND id = p_invoice_id;
END
$$;

CREATE FUNCTION billing.period_billed(r billing.accounts) RETURNS bigint
  LANGUAGE sql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT CASE WHEN billing.plan_is_free(r.plan_id) THEN 0
                ELSE coalesce(r.period_billed_micros, billing.period_price(r.account_id, r.plan_id, r.billing_interval)) END
  $$;
REVOKE ALL ON FUNCTION billing.period_billed(billing.accounts) FROM PUBLIC;

CREATE OR REPLACE FUNCTION billing.issue_proration(p_account_id uuid, p_plan_id text) RETURNS SETOF billing.invoices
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
  v_charged bigint;
BEGIN
  PERFORM billing.require_own(p_account_id);
  SELECT * INTO r FROM billing.accounts WHERE account_id = p_account_id FOR UPDATE;
  SELECT * INTO v_old FROM billing.plans WHERE id = r.plan_id;
  SELECT * INTO v_new FROM billing.plans WHERE id = p_plan_id;
  IF r.status NOT IN ('active', 'past_due') OR v_old.id IS NULL OR v_new.id IS NULL OR v_new.id = v_old.id
     OR r.period_start IS NULL OR r.period_end IS NULL OR r.period_end <= v_at THEN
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
  IF v_running AND r.status = 'active' THEN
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
