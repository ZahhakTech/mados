-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE billing.invoices ADD COLUMN from_plan_id text;

CREATE TABLE billing.tax_rates (
  account_id uuid NOT NULL,
  address jsonb NOT NULL,
  rate_bps int NOT NULL CHECK (rate_bps BETWEEN 0 AND 10000),
  answered_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, address)
);
ALTER TABLE billing.tax_rates ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing.tax_rates FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON billing.tax_rates TO mados_migrator USING (true) WITH CHECK (true);
INSERT INTO tenancy.purge_keeps (relation, rows, why) VALUES
  ('billing.tax_rates', NULL, 'The tax rates the provider gave for the billing addresses, kept with the invoices they taxed.');

CREATE FUNCTION billing.tax_bps(p_account_id uuid, p_details jsonb) RETURNS int
  LANGUAGE plpgsql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v int;
BEGIN
  SELECT rate_bps INTO v FROM billing.tax_rates WHERE account_id = p_account_id AND address = coalesce(p_details -> 'address', 'null'::jsonb);
  IF v IS NULL THEN
    RAISE EXCEPTION 'no tax rate is known for the billing address' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN v;
END
$$;
REVOKE ALL ON FUNCTION billing.tax_bps(uuid, jsonb) FROM PUBLIC;

DROP FUNCTION billing.issue_start(uuid, text, int);
CREATE FUNCTION billing.issue_start(p_account_id uuid, p_plan_id text) RETURNS SETOF billing.invoices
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
  IF r.account_id IS NULL OR v.id IS NULL OR r.status NOT IN ('none', 'ended') THEN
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
            billing.share(v.price_micros - v_credit, billing.tax_bps(p_account_id, r.details), 10000, v.currency), 0, r.details)
    RETURNING *;
END
$$;

DROP FUNCTION billing.issue_proration(uuid, text, int);
CREATE FUNCTION billing.issue_proration(p_account_id uuid, p_plan_id text) RETURNS SETOF billing.invoices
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
     OR r.period_start IS NULL OR r.period_end IS NULL OR r.period_end <= v_at THEN
    RETURN;
  END IF;
  v_charged := billing.share(v_new.price_micros - v_old.price_micros, extract(epoch FROM r.period_end - v_at) * 1000, extract(epoch FROM r.period_end - r.period_start) * 1000, r.currency);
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
  AS $$
DECLARE
  r billing.accounts;
  v_old billing.plans;
  v_new billing.plans;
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
  v_running := r.status <> 'trialing' AND r.period_start IS NOT NULL AND r.period_end IS NOT NULL AND r.period_end > v_at;
  IF v_running AND v_new.price_micros > v_old.price_micros THEN
    v_owed := billing.share(v_new.price_micros - v_old.price_micros, extract(epoch FROM r.period_end - v_at) * 1000, extract(epoch FROM r.period_end - r.period_start) * 1000, r.currency);
  END IF;
  IF v_owed > 0 THEN
    UPDATE billing.invoices SET applied_at = v_at
     WHERE account_id = p_account_id AND id = p_invoice_id AND kind = 'proration' AND status = 'paid' AND applied_at IS NULL
       AND from_plan_id = v_old.id AND plan_id = v_new.id AND period_start = r.period_start AND period_end = r.period_end AND subtotal_micros >= v_owed;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'a dearer Plan needs the paid change invoice for this move' USING ERRCODE = 'insufficient_privilege';
    END IF;
  ELSIF v_running AND v_new.price_micros < v_old.price_micros AND r.status = 'active' THEN
    v_credit := billing.share(v_old.price_micros - v_new.price_micros, extract(epoch FROM r.period_end - v_at) * 1000, extract(epoch FROM r.period_end - r.period_start) * 1000, r.currency);
  END IF;
  UPDATE billing.accounts
     SET plan_id = p_plan_id, allowance = greatest(allowance, coalesce(v_new.included_sub_accounts, 0)), credit_micros = credit_micros + v_credit
   WHERE account_id = p_account_id;
  RETURN v_credit;
END
$$;

REVOKE ALL ON FUNCTION billing.issue_start(uuid, text), billing.issue_proration(uuid, text), billing.change_plan(uuid, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION billing.issue_start(uuid, text), billing.issue_proration(uuid, text), billing.change_plan(uuid, text, uuid) TO mados_app;
