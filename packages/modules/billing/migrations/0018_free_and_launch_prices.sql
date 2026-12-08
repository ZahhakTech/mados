-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE billing.plans
  ADD COLUMN launch_price_micros bigint CHECK (launch_price_micros >= 0),
  ADD COLUMN extra_minimum_micros bigint CHECK (extra_minimum_micros >= 0);

CREATE TABLE billing.launch_offer (
  id int PRIMARY KEY CHECK (id = 1),
  places int NOT NULL CHECK (places >= 0),
  taken int NOT NULL DEFAULT 0 CHECK (taken >= 0)
);
ALTER TABLE billing.launch_offer ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing.launch_offer FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON billing.launch_offer TO mados_migrator USING (true) WITH CHECK (true);

CREATE TABLE billing.launch_places (
  account_id uuid PRIMARY KEY REFERENCES public.accounts (id),
  place int NOT NULL UNIQUE CHECK (place > 0),
  taken_at timestamptz NOT NULL,
  left_at timestamptz
);
ALTER TABLE billing.launch_places ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing.launch_places FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON billing.launch_places TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_own_account ON billing.launch_places FOR SELECT TO mados_app
  USING (account_id = tenancy.account_id() AND tenancy.sub_account_id() IS NULL);
GRANT SELECT ON billing.launch_places TO mados_app;
INSERT INTO tenancy.purge_keeps (relation, rows, why) VALUES
  ('billing.launch_places', NULL, 'Which Accounts took a launch price and when they left it, so a place is never given twice.');

CREATE FUNCTION billing.plan_is_free(p_plan_id text) RETURNS boolean
  LANGUAGE sql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT coalesce((SELECT p.price_micros = 0 AND p.extra_minimum_micros IS NULL AND p.launch_price_micros IS NULL FROM billing.plans p WHERE p.id = p_plan_id), false)
  $$;
REVOKE ALL ON FUNCTION billing.plan_is_free(text) FROM PUBLIC;

CREATE FUNCTION billing.holds_launch_place(p_account_id uuid) RETURNS boolean
  LANGUAGE sql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$ SELECT EXISTS (SELECT 1 FROM billing.launch_places WHERE account_id = p_account_id AND left_at IS NULL) $$;
REVOKE ALL ON FUNCTION billing.holds_launch_place(uuid) FROM PUBLIC;

CREATE FUNCTION billing.plan_price(p_account_id uuid, p_plan_id text) RETURNS bigint
  LANGUAGE sql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT CASE WHEN p.launch_price_micros IS NOT NULL AND billing.holds_launch_place(p_account_id) THEN p.launch_price_micros ELSE p.price_micros END
      FROM billing.plans p WHERE p.id = p_plan_id
  $$;
REVOKE ALL ON FUNCTION billing.plan_price(uuid, text) FROM PUBLIC;

CREATE FUNCTION billing.take_launch_place(p_account_id uuid, p_plan_id text) RETURNS boolean
  LANGUAGE plpgsql VOLATILE
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_place int;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM billing.plans WHERE id = p_plan_id AND launch_price_micros IS NOT NULL) THEN
    RETURN billing.holds_launch_place(p_account_id);
  END IF;
  IF EXISTS (SELECT 1 FROM billing.launch_places WHERE account_id = p_account_id) THEN
    RETURN billing.holds_launch_place(p_account_id);
  END IF;
  UPDATE billing.launch_offer SET taken = taken + 1 WHERE id = 1 AND taken < places RETURNING taken INTO v_place;
  IF v_place IS NULL THEN
    RETURN false;
  END IF;
  INSERT INTO billing.launch_places (account_id, place, taken_at) VALUES (p_account_id, v_place, billing.now());
  RETURN true;
END
$$;
REVOKE ALL ON FUNCTION billing.take_launch_place(uuid, text) FROM PUBLIC;

CREATE FUNCTION billing.follow_launch_place() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  r billing.accounts;
BEGIN
  SELECT * INTO r FROM billing.accounts WHERE account_id = NEW.account_id;
  IF r.account_id IS NULL THEN
    RETURN NULL;
  END IF;
  IF r.status IN ('trialing', 'active', 'past_due') AND EXISTS (SELECT 1 FROM billing.plans p WHERE p.id = r.plan_id AND p.launch_price_micros IS NOT NULL) THEN
    PERFORM billing.take_launch_place(r.account_id, r.plan_id);
  ELSE
    UPDATE billing.launch_places SET left_at = billing.now() WHERE account_id = r.account_id AND left_at IS NULL;
  END IF;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION billing.follow_launch_place() FROM PUBLIC;
CREATE CONSTRAINT TRIGGER accounts_launch_place AFTER INSERT OR UPDATE OF plan_id, status ON billing.accounts
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION billing.follow_launch_place();

CREATE FUNCTION billing.run_free(p_account_id uuid, p_plan_id text) RETURNS void
  LANGUAGE plpgsql VOLATILE
  SET search_path = pg_catalog, pg_temp
  SET timezone = 'UTC'
  AS $$
DECLARE
  v billing.plans;
  v_at timestamptz := billing.now();
BEGIN
  SELECT * INTO v FROM billing.plans WHERE id = p_plan_id;
  IF v.id IS NULL OR NOT billing.plan_is_free(p_plan_id) THEN
    RAISE EXCEPTION 'Plan % costs something: it starts with a card', p_plan_id USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE billing.accounts
     SET status = 'active', plan_id = p_plan_id, started_at = coalesce(started_at, v_at), anchor = v_at, period_start = v_at,
         period_end = v_at + interval '1 month', allowance = coalesce(v.included_sub_accounts, 0), cancel_at = NULL, past_due_since = NULL, suspends_at = NULL
   WHERE account_id = p_account_id AND status IN ('none', 'ended');
  IF NOT FOUND THEN
    RAISE EXCEPTION 'a Plan is already running' USING ERRCODE = 'insufficient_privilege';
  END IF;
END
$$;
REVOKE ALL ON FUNCTION billing.run_free(uuid, text) FROM PUBLIC;

CREATE FUNCTION billing.start_free(p_account_id uuid, p_plan_id text) RETURNS void
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  PERFORM billing.require_own(p_account_id);
  PERFORM billing.run_free(p_account_id, p_plan_id);
END
$$;
REVOKE ALL ON FUNCTION billing.start_free(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION billing.start_free(uuid, text) TO mados_app;

CREATE FUNCTION billing.signup_free(p_plan_id text) RETURNS void
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_account uuid := tenancy.created_account();
BEGIN
  IF v_account IS NULL OR tenancy.account_id() IS DISTINCT FROM v_account OR tenancy.sub_account_id() IS NOT NULL
     OR NOT EXISTS (SELECT 1 FROM public.account_creations c WHERE c.id = v_account AND c.made_by = 'signup') THEN
    RAISE EXCEPTION 'only a sign-up starts a Plan this way, for the Account it just made' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM billing.accounts WHERE account_id = v_account AND status = 'none') THEN
    RAISE EXCEPTION 'a sign-up starts a Plan once, with none running' USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM billing.run_free(v_account, p_plan_id);
END
$$;
REVOKE ALL ON FUNCTION billing.signup_free(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION billing.signup_free(text) TO mados_app;

CREATE OR REPLACE FUNCTION billing.start_trial(p_account_id uuid, p_plan_id text) RETURNS void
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
  UPDATE billing.accounts a
     SET status = 'trialing', plan_id = p_plan_id, started_at = coalesce(started_at, v_at), trial_started_at = v_at,
         trial_ends_at = v_at + make_interval(days => v.trial_days), trial_used = true, anchor = NULL, period_start = NULL, period_end = NULL,
         allowance = coalesce(v.included_sub_accounts, 0), cancel_at = NULL, past_due_since = NULL, suspends_at = NULL
   WHERE account_id = p_account_id AND NOT trial_used
     AND (status IN ('none', 'ended') OR (status = 'active' AND billing.plan_is_free(a.plan_id)));
  IF NOT FOUND THEN
    RAISE EXCEPTION 'a trial is once per Account, with no paid Plan running' USING ERRCODE = 'insufficient_privilege';
  END IF;
END
$$;

CREATE OR REPLACE FUNCTION billing.issue_start(p_account_id uuid, p_plan_id text) RETURNS SETOF billing.invoices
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
         cancel_at = NULL, past_due_since = NULL, suspends_at = NULL, credit_micros = credit_micros - v_credit
   WHERE account_id = p_account_id AND credit_micros >= v_credit
     AND (status IN ('none', 'ended') OR (status = 'active' AND billing.plan_is_free(a.plan_id)));
  IF NOT FOUND THEN
    RAISE EXCEPTION 'a paid Plan is already running, or the credit the invoice took is gone' USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE billing.invoices SET applied_at = billing.now() WHERE account_id = p_account_id AND id = p_invoice_id;
END
$$;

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
  v_old_price := billing.plan_price(p_account_id, v_old.id);
  v_new_price := billing.plan_price(p_account_id, v_new.id);
  IF r.status NOT IN ('active', 'past_due') OR v_old.id IS NULL OR v_new.id IS NULL OR v_new_price <= v_old_price
     OR r.period_start IS NULL OR r.period_end IS NULL OR r.period_end <= v_at THEN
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
  v_old_price := billing.plan_price(p_account_id, v_old.id);
  v_new_price := billing.plan_price(p_account_id, v_new.id);
  v_running := r.status <> 'trialing' AND r.period_start IS NOT NULL AND r.period_end IS NOT NULL AND r.period_end > v_at;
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
           allowance = coalesce(v_new.included_sub_accounts, 0), cancel_at = NULL
     WHERE account_id = p_account_id;
    RETURN 0;
  END IF;
  UPDATE billing.accounts
     SET plan_id = p_plan_id, allowance = greatest(allowance, coalesce(v_new.included_sub_accounts, 0)), credit_micros = credit_micros + v_credit,
         cancel_at = CASE WHEN billing.plan_is_free(p_plan_id) THEN NULL ELSE cancel_at END
   WHERE account_id = p_account_id;
  RETURN v_credit;
END
$$;
