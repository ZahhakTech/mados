-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE billing.start_charge_attempts (
  account_id uuid PRIMARY KEY REFERENCES public.accounts (id),
  invoice jsonb NOT NULL,
  provider text NOT NULL,
  charge_key text NOT NULL,
  card_ref text NOT NULL,
  card jsonb,
  asked_at timestamptz NOT NULL
);
ALTER TABLE billing.start_charge_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing.start_charge_attempts FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON billing.start_charge_attempts TO mados_migrator USING (true) WITH CHECK (true);

INSERT INTO secrets.plain_columns (relation, column_name, why) VALUES
  ('billing.start_charge_attempts', 'card_ref', 'The saved card reference for the original Plan start, chargeable only with our payment provider key.');
INSERT INTO tenancy.purge_keeps (relation, rows, why) VALUES
  ('billing.start_charge_attempts', NULL, 'An unresolved Plan payment and its original invoice, kept until the charge is settled.');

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
  PERFORM billing.take_launch_place(p_account_id, p_plan_id);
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
  v_price := billing.plan_price(p_account_id, p_plan_id);
  v_end := v_at + interval '1 month';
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

CREATE FUNCTION billing.finish_start_charge() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  DELETE FROM billing.start_charge_attempts WHERE account_id = NEW.account_id AND invoice ->> 'id' = NEW.id::text;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION billing.finish_start_charge() FROM PUBLIC;
CREATE TRIGGER finish_start_charge AFTER UPDATE OF applied_at ON billing.invoices
  FOR EACH ROW WHEN (NEW.kind = 'start' AND NEW.applied_at IS NOT NULL)
  EXECUTE FUNCTION billing.finish_start_charge();
