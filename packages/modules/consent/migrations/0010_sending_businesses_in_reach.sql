-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

DROP POLICY app_own_account ON sending_businesses;
CREATE POLICY app_in_reach ON sending_businesses TO mados_app
  USING (account_id = tenancy.account_id() AND (sub_account_id = ANY (tenancy.sub_account_ids())
         OR EXISTS (SELECT 1 FROM sending_business_uses u WHERE u.account_id = sending_businesses.account_id AND u.sending_business_id = sending_businesses.id)))
  WITH CHECK (account_id = tenancy.account_id() AND (sub_account_id = ANY (tenancy.sub_account_ids())
         OR EXISTS (SELECT 1 FROM sending_business_uses u WHERE u.account_id = sending_businesses.account_id AND u.sending_business_id = sending_businesses.id)));
