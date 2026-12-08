-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE billing.plans
  ADD COLUMN branding text NOT NULL DEFAULT 'full',
  ADD COLUMN rebilling boolean NOT NULL DEFAULT true;

CREATE OR REPLACE VIEW tenancy.plan_feature_restrictions AS
  SELECT a.account_id, p.branding, p.rebilling FROM billing.accounts a
    JOIN billing.plans p ON p.id = a.plan_id
   WHERE a.status IN ('active', 'trialing', 'past_due') AND (p.branding <> 'full' OR NOT p.rebilling);
