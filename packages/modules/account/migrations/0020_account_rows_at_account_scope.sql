-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['account_state', 'client_plans', 'plan_signups', 'rebilling_settings', 'resale_prices', 'onboarding_checklists', 'client_bulk_jobs', 'handovers'] LOOP
    PERFORM tenancy.account_rows_policies(format('public.%I', t)::regclass, 'account_id = tenancy.account_id()', false);
  END LOOP;
END
$$;
