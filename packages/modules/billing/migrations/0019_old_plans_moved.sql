-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

UPDATE billing.accounts
   SET plan_id = 'free', status = 'active', trial_ends_at = billing.now(), anchor = billing.now(), period_start = billing.now(),
       period_end = billing.now() + interval '1 month', allowance = 0, cancel_at = NULL
 WHERE plan_id = 'business' AND status = 'trialing';

UPDATE billing.accounts SET plan_id = 'free', cancel_at = NULL WHERE plan_id = 'business';

UPDATE billing.accounts SET plan_id = 'studio' WHERE plan_id = 'starter';
