-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION billing.signup_trial(p_plan_id text) RETURNS void
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_account uuid := tenancy.created_account();
  v billing.plans;
  v_at timestamptz := billing.now();
BEGIN
  IF v_account IS NULL OR tenancy.account_id() IS DISTINCT FROM v_account OR tenancy.sub_account_id() IS NOT NULL
     OR NOT EXISTS (SELECT 1 FROM public.account_creations c WHERE c.id = v_account AND c.made_by = 'signup') THEN
    RAISE EXCEPTION 'only a sign-up starts a trial this way, for the Account it just made' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT * INTO v FROM billing.plans WHERE id = p_plan_id;
  IF NOT FOUND OR v.trial_days = 0 THEN
    RAISE EXCEPTION 'Plan % has no trial', p_plan_id USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE billing.accounts
     SET status = 'trialing', plan_id = p_plan_id, started_at = coalesce(started_at, v_at), trial_started_at = v_at,
         trial_ends_at = v_at + make_interval(days => v.trial_days), trial_used = true, anchor = NULL, period_start = NULL, period_end = NULL,
         allowance = coalesce(v.included_sub_accounts, 0), cancel_at = NULL, past_due_since = NULL, suspends_at = NULL
   WHERE account_id = v_account AND status = 'none' AND NOT trial_used;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'a trial is once per Account, with no Plan running' USING ERRCODE = 'insufficient_privilege';
  END IF;
END
$$;
REVOKE ALL ON FUNCTION billing.signup_trial(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION billing.signup_trial(text) TO mados_app;
