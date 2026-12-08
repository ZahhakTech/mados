-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

DROP POLICY app_own_account ON accounts;
CREATE POLICY app_own_account ON accounts FOR SELECT TO mados_app
  USING (id = tenancy.account_id());
CREATE POLICY app_own_account_changes ON accounts FOR UPDATE TO mados_app
  USING (id = tenancy.account_id() AND tenancy.sub_account_id() IS NULL)
  WITH CHECK (id = tenancy.account_id() AND tenancy.sub_account_id() IS NULL);
