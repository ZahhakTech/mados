-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE VIEW tenancy.plan_feature_restrictions AS
  SELECT NULL::uuid AS account_id, NULL::text AS branding, NULL::boolean AS rebilling WHERE false;

CREATE VIEW tenancy.account_plan_features WITH (security_barrier = true) AS
  SELECT a.id AS account_id, coalesce(r.branding, 'full') AS branding, coalesce(r.rebilling, true) AS rebilling
    FROM public.accounts a LEFT JOIN tenancy.plan_feature_restrictions r ON r.account_id = a.id
   WHERE pg_has_role(current_user, 'mados_migrator', 'MEMBER') OR a.id = (SELECT tenancy.account_id());
GRANT SELECT ON tenancy.account_plan_features TO mados_app;
