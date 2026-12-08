-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['accounts', 'invoices', 'activity', 'mail'] LOOP
    EXECUTE format('DROP POLICY app_own_account ON billing.%I', t);
    EXECUTE format(
      'CREATE POLICY app_own_account ON billing.%I TO mados_app
         USING (account_id = tenancy.account_id() AND tenancy.sub_account_id() IS NULL)
         WITH CHECK (account_id = tenancy.account_id() AND tenancy.sub_account_id() IS NULL)',
      t);
  END LOOP;
END
$$;
