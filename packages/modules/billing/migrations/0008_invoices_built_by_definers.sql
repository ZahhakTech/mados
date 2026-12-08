-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE billing.clock (
  id int PRIMARY KEY CHECK (id = 1),
  offset_ms bigint NOT NULL DEFAULT 0
);
ALTER TABLE billing.clock ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing.clock FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON billing.clock TO mados_migrator USING (true) WITH CHECK (true);

CREATE FUNCTION billing.now() RETURNS timestamptz
  LANGUAGE sql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$ SELECT now() + make_interval(secs => coalesce((SELECT offset_ms FROM billing.clock WHERE id = 1), 0) / 1000.0) $$;
REVOKE ALL ON FUNCTION billing.now() FROM PUBLIC;

CREATE FUNCTION billing.minor_unit(p_currency text) RETURNS bigint
  LANGUAGE sql IMMUTABLE
  AS $$ SELECT CASE
    WHEN p_currency IN ('BIF', 'CLP', 'DJF', 'GNF', 'ISK', 'JPY', 'KMF', 'KRW', 'PYG', 'RWF', 'UGX', 'UYI', 'VND', 'VUV', 'XAF', 'XOF', 'XPF') THEN 1000000
    WHEN p_currency IN ('BHD', 'IQD', 'JOD', 'KWD', 'LYD', 'OMR', 'TND') THEN 1000
    ELSE 10000 END::bigint $$;
CREATE FUNCTION billing.share(p_amount bigint, p_numerator numeric, p_denominator numeric, p_currency text) RETURNS bigint
  LANGUAGE sql IMMUTABLE
  AS $$ SELECT (floor((floor((p_amount * p_numerator * 2 + p_denominator) / (p_denominator * 2)) + billing.minor_unit(p_currency) / 2.0) / billing.minor_unit(p_currency)) * billing.minor_unit(p_currency))::bigint $$;
REVOKE ALL ON FUNCTION billing.minor_unit(text), billing.share(bigint, numeric, numeric, text) FROM PUBLIC;

ALTER TABLE billing.plans ADD COLUMN name text NOT NULL DEFAULT '';

CREATE FUNCTION billing.invoice_totals() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  NEW.subtotal_micros := (SELECT coalesce(sum((l -> 'amount' ->> 'amountMicros')::bigint), 0) FROM jsonb_array_elements(NEW.lines) l);
  NEW.total_micros := NEW.subtotal_micros + NEW.tax_micros;
  RETURN NEW;
END
$$;
CREATE TRIGGER invoice_totals BEFORE INSERT OR UPDATE OF lines, tax_micros, subtotal_micros, total_micros ON billing.invoices
  FOR EACH ROW EXECUTE FUNCTION billing.invoice_totals();
ALTER TABLE billing.invoices ADD CONSTRAINT invoices_tax CHECK (tax_micros >= 0);

ALTER TABLE billing.invoices ADD COLUMN applied_at timestamptz;

REVOKE INSERT ON billing.invoices FROM mados_app;
REVOKE UPDATE (next_number) ON billing.accounts FROM mados_app;

CREATE FUNCTION billing.next_invoice_number(p_account_id uuid) RETURNS text
  LANGUAGE plpgsql VOLATILE
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v text;
BEGIN
  UPDATE billing.accounts SET next_number = next_number + 1 WHERE account_id = p_account_id
    RETURNING invoice_prefix || '-' || lpad((next_number - 1)::text, 4, '0') INTO v;
  RETURN v;
END
$$;
REVOKE ALL ON FUNCTION billing.next_invoice_number(uuid) FROM PUBLIC;

CREATE FUNCTION billing.issue_start(p_account_id uuid, p_plan_id text, p_tax_bps int) RETURNS SETOF billing.invoices
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  SET timezone = 'UTC'
  AS $$
DECLARE
  r billing.accounts;
  v billing.plans;
  v_at timestamptz := billing.now();
  v_end timestamptz;
  v_credit bigint;
  v_lines jsonb;
BEGIN
  PERFORM billing.require_own(p_account_id);
  SELECT * INTO r FROM billing.accounts WHERE account_id = p_account_id FOR UPDATE;
  SELECT * INTO v FROM billing.plans WHERE id = p_plan_id;
  IF r.account_id IS NULL OR v.id IS NULL OR r.status NOT IN ('none', 'ended') OR p_tax_bps < 0 OR p_tax_bps > 10000 THEN
    RAISE EXCEPTION 'a start invoice is for a configured Plan, with no Plan running' USING ERRCODE = 'insufficient_privilege';
  END IF;
  v_end := v_at + interval '1 month';
  v_credit := least(r.credit_micros, v.price_micros);
  v_lines := jsonb_build_array(jsonb_build_object('kind', 'plan', 'description', v.name || ' Plan, ' || to_char(v_at, 'YYYY-MM-DD') || ' to ' || to_char(v_end, 'YYYY-MM-DD'),
    'amount', jsonb_build_object('amountMicros', v.price_micros, 'currency', v.currency), 'subAccountId', NULL, 'usage', NULL));
  IF v_credit > 0 THEN
    v_lines := v_lines || jsonb_build_array(jsonb_build_object('kind', 'credit', 'description', 'Credit from a change of Plan',
      'amount', jsonb_build_object('amountMicros', -v_credit, 'currency', v.currency), 'subAccountId', NULL, 'usage', NULL));
  END IF;
  RETURN QUERY
    INSERT INTO billing.invoices (account_id, id, number, kind, plan_id, status, period_start, period_end, issued_at, lines, currency, subtotal_micros, tax_micros, total_micros, billed_to)
    VALUES (p_account_id, gen_random_uuid(), billing.next_invoice_number(p_account_id), 'start', v.id, 'open', v_at, v_end, v_at, v_lines, v.currency, 0,
            billing.share(v.price_micros - v_credit, p_tax_bps, 10000, v.currency), 0, r.details)
    RETURNING *;
END
$$;

CREATE FUNCTION billing.issue_proration(p_account_id uuid, p_plan_id text, p_tax_bps int) RETURNS SETOF billing.invoices
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  SET timezone = 'UTC'
  AS $$
DECLARE
  r billing.accounts;
  v_old billing.plans;
  v_new billing.plans;
  v_at timestamptz := billing.now();
  v_charged bigint;
BEGIN
  PERFORM billing.require_own(p_account_id);
  SELECT * INTO r FROM billing.accounts WHERE account_id = p_account_id FOR UPDATE;
  SELECT * INTO v_old FROM billing.plans WHERE id = r.plan_id;
  SELECT * INTO v_new FROM billing.plans WHERE id = p_plan_id;
  IF r.status NOT IN ('active', 'past_due') OR v_old.id IS NULL OR v_new.id IS NULL OR v_new.price_micros <= v_old.price_micros
     OR r.period_start IS NULL OR r.period_end IS NULL OR r.period_end <= v_at OR p_tax_bps < 0 OR p_tax_bps > 10000 THEN
    RETURN;
  END IF;
  v_charged := billing.share(v_new.price_micros - v_old.price_micros, extract(epoch FROM r.period_end - v_at) * 1000, extract(epoch FROM r.period_end - r.period_start) * 1000, r.currency);
  IF v_charged <= 0 THEN
    RETURN;
  END IF;
  RETURN QUERY
    INSERT INTO billing.invoices (account_id, id, number, kind, plan_id, status, period_start, period_end, issued_at, lines, currency, subtotal_micros, tax_micros, total_micros, billed_to)
    VALUES (p_account_id, gen_random_uuid(), billing.next_invoice_number(p_account_id), 'proration', v_new.id, 'open', r.period_start, r.period_end, v_at,
            jsonb_build_array(jsonb_build_object('kind', 'proration', 'description', v_old.name || ' to ' || v_new.name || ' Plan, ' || to_char(v_at, 'YYYY-MM-DD') || ' to ' || to_char(r.period_end, 'YYYY-MM-DD'),
              'amount', jsonb_build_object('amountMicros', v_charged, 'currency', r.currency), 'subAccountId', NULL, 'usage', NULL)),
            r.currency, 0, billing.share(v_charged, p_tax_bps, 10000, r.currency), 0, r.details)
    RETURNING *;
END
$$;

DROP FUNCTION billing.start_trial(uuid, text, timestamptz);
CREATE FUNCTION billing.start_trial(p_account_id uuid, p_plan_id text) RETURNS void
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v billing.plans;
  v_at timestamptz := billing.now();
BEGIN
  PERFORM billing.require_own(p_account_id);
  SELECT * INTO v FROM billing.plans WHERE id = p_plan_id;
  IF NOT FOUND OR v.trial_days = 0 THEN
    RAISE EXCEPTION 'Plan % has no trial', p_plan_id USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE billing.accounts
     SET status = 'trialing', plan_id = p_plan_id, started_at = coalesce(started_at, v_at), trial_started_at = v_at,
         trial_ends_at = v_at + make_interval(days => v.trial_days), trial_used = true, anchor = NULL, period_start = NULL, period_end = NULL,
         allowance = coalesce(v.included_sub_accounts, 0), cancel_at = NULL, past_due_since = NULL, suspends_at = NULL
   WHERE account_id = p_account_id AND status IN ('none', 'ended') AND NOT trial_used;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'a trial is once per Account, with no Plan running' USING ERRCODE = 'insufficient_privilege';
  END IF;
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
  UPDATE billing.accounts
     SET status = 'active', plan_id = i.plan_id, started_at = coalesce(started_at, i.period_start), anchor = i.period_start,
         period_start = i.period_start, period_end = i.period_end, allowance = coalesce(v.included_sub_accounts, 0), trial_used = true,
         cancel_at = NULL, past_due_since = NULL, suspends_at = NULL, credit_micros = credit_micros - v_credit
   WHERE account_id = p_account_id AND status IN ('none', 'ended') AND credit_micros >= v_credit;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'a Plan is already running, or the credit the invoice took is gone' USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE billing.invoices SET applied_at = billing.now() WHERE account_id = p_account_id AND id = p_invoice_id;
END
$$;

DROP FUNCTION billing.change_plan(uuid, text, bigint, uuid);
CREATE FUNCTION billing.change_plan(p_account_id uuid, p_plan_id text, p_invoice_id uuid) RETURNS bigint
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  r billing.accounts;
  v_old billing.plans;
  v_new billing.plans;
  v_at timestamptz := billing.now();
  v_running boolean;
  v_credit bigint := 0;
BEGIN
  PERFORM billing.require_own(p_account_id);
  SELECT * INTO r FROM billing.accounts WHERE account_id = p_account_id FOR UPDATE;
  SELECT * INTO v_old FROM billing.plans WHERE id = r.plan_id;
  SELECT * INTO v_new FROM billing.plans WHERE id = p_plan_id;
  IF r.status NOT IN ('trialing', 'active', 'past_due') OR v_old.id IS NULL OR v_new.id IS NULL OR v_new.id = v_old.id THEN
    RAISE EXCEPTION 'a Plan changes only from a running Plan to another' USING ERRCODE = 'insufficient_privilege';
  END IF;
  v_running := r.status <> 'trialing' AND r.period_start IS NOT NULL AND r.period_end IS NOT NULL AND r.period_end > v_at;
  IF v_running AND v_new.price_micros > v_old.price_micros
     AND billing.share(v_new.price_micros - v_old.price_micros, extract(epoch FROM r.period_end - v_at) * 1000, extract(epoch FROM r.period_end - r.period_start) * 1000, r.currency) > 0 THEN
    UPDATE billing.invoices SET applied_at = v_at
     WHERE account_id = p_account_id AND id = p_invoice_id AND kind = 'proration' AND status = 'paid' AND plan_id = p_plan_id AND applied_at IS NULL;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'a dearer Plan needs its paid change invoice' USING ERRCODE = 'insufficient_privilege';
    END IF;
  ELSIF v_running AND v_new.price_micros < v_old.price_micros THEN
    v_credit := billing.share(v_old.price_micros - v_new.price_micros, extract(epoch FROM r.period_end - v_at) * 1000, extract(epoch FROM r.period_end - r.period_start) * 1000, r.currency);
  END IF;
  UPDATE billing.accounts
     SET plan_id = p_plan_id, allowance = greatest(allowance, coalesce(v_new.included_sub_accounts, 0)), credit_micros = credit_micros + v_credit
   WHERE account_id = p_account_id;
  RETURN v_credit;
END
$$;

REVOKE ALL ON FUNCTION billing.issue_start(uuid, text, int), billing.issue_proration(uuid, text, int), billing.start_trial(uuid, text), billing.change_plan(uuid, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION billing.issue_start(uuid, text, int), billing.issue_proration(uuid, text, int), billing.start_trial(uuid, text), billing.change_plan(uuid, text, uuid) TO mados_app;
